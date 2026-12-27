// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "../../lib/settings";
import { CONTACT_EMAIL } from "../../lib/site";
import { AppStore, type ChannelHandle } from "../store";
import { SignalClient } from "../../lib/signaling";
import { fakeStorage, offlineSignal, silentRouter, stopStoresAfterEach } from "../testing/fakes";
import { LiveScreen, RESTART_CONFIRM_MIN_MS, RESTART_CONFIRM_MS } from "./liveScreen";
import { PAIRING_SHOWN_MS, SettingsScreen } from "./settingsScreen";

// No session or control room outlives the test that opened it.
stopStoresAfterEach();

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
  /// The hold that was asked for; a real channel keeps it through reconnects.
  holdWanted = false;
  setHold(held: boolean) {
    this.holdWanted = held;
  }
  setVolume() {}
  restarts = 0;
  restart() {
    this.restarts += 1;
  }
  /// Undefined, like an engine that leaves the judgement to its state.
  canRestart?: boolean;
}

const makeStore = () => {
  const settings = new Settings(fakeStorage());
  settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
  const channel = new FakeChannel();
  const store = new AppStore({
    signal: offlineSignal(),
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

  it("says above the captions while a transcript is being saved, and when it is not", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    const note = () => host.querySelector<HTMLElement>(".transcript-note")!;
    store.goLive();
    screen.update();
    expect(note().hidden).toBe(true);
    store.stopLive();
    store.setSaveTranscripts(true);
    store.goLive();
    screen.update();
    expect(note().hidden).toBe(false);
    expect(note().textContent).toBe("Saving transcript on this laptop");
    vi.spyOn(store.transcripts, "sharing", "get").mockReturnValue(true);
    screen.update();
    expect(note().textContent).toContain("shared after End Session");
    store.transcripts.failing = true;
    screen.update();
    expect(note().textContent).toContain("not being saved");
    store.stopLive();
    screen.update();
    expect(note().hidden).toBe(true);
  });

  // The label and the press must read the same thing. Read from the socket's
  // state, the button said "Hold" on a held feed that was mid-reconnect —
  // and pressing it resumed, translating what the operator meant to hold.
  it("says Resume for a held session whose feed is mid-reconnect, and the press resumes", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    const button = () => [...host.querySelectorAll("button")].find((b) => /^(Hold|Resume)$/.test(b.textContent ?? ""))!;

    store.setHold(true);
    channel.state = { kind: "reconnecting", attempt: 1 };
    screen.update();
    expect(button().textContent).toBe("Resume");

    button().click();
    expect(channel.holdWanted).toBe(false);
    screen.update();
    expect(button().textContent).toBe("Hold");
  });

  it("compares the speaker and every live feed, then follows the chosen history by identity", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    Object.assign(channel, { speakerLine: { id: 0, text: "Tere.", isFinal: true } });
    channel.captions.lines = [{ id: 0, text: "Hello.", isFinal: true }];
    const other = new FakeChannel();
    other.targetLanguage = "es";
    other.captions.lines = [{ id: 0, text: "Hola", isFinal: false }];
    store.channels.push(other);
    screen.update();
    const overview = host.querySelector<HTMLElement>(".caption-overview")!;
    expect(overview.children.length).toBe(3);
    expect(overview.textContent).toMatch(/Speaker.*Tere.*English.*Hello.*Spanish.*Hola/);
    expect(JSON.stringify(store.remoteSnapshot())).not.toContain("Tere.");
    const spanishPill = [...host.querySelectorAll<HTMLButtonElement>(".caption-pill")].find(
      (b) => b.textContent === "Spanish",
    )!;
    spanishPill.click();
    expect(overview.hidden).toBe(true);
    expect(host.querySelector(".captions")?.textContent).toBe("Hola");
    store.channels.pop();
    screen.update();
    expect(overview.hidden).toBe(false);
    expect(overview.textContent).not.toContain("Hola");
    expect(host.querySelector(".captions")?.textContent).toBe("Hello.");
    store.stopLive();
    screen.update();
    expect(host.textContent).not.toContain("Tere.");
    screen.unmount();
  });

  it("keeps setup checks actionable and refuses a test tone during live translation", async () => {
    const { SetupScreen } = await import("./setupScreen");
    const { store } = makeStore();
    const screen = new SetupScreen(store);
    screen.mount(host);
    expect(host.querySelectorAll(".setup-row")).toHaveLength(5);
    expect(host.querySelector(".setup-row.optional")?.textContent).toContain("Phones");
    const tone = [...host.querySelectorAll("button")].find((b) => b.textContent === "Send test tone")!;
    expect(tone.disabled).toBe(false);
    store.goLive();
    screen.update();
    expect(tone.disabled).toBe(true);
    screen.unmount();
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

// Settings already had the number: "Caption lines on screen".
describe("LiveScreen captions well height", () => {
  it("is as many rows tall as the setting says, and follows a change", () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    const well = host.querySelector<HTMLElement>(".captions")!;
    expect(well.style.getPropertyValue("--caption-rows")).toBe("6");
    store.settings.captionLineCount = 10;
    screen.update();
    expect(well.style.getPropertyValue("--caption-rows")).toBe("10");
  });

  // The caption buffer takes its line count at Go Live. A well resized
  // mid-service would disagree with it, and move the screen under the operator.
  it("holds its height through a session, and takes a change when it ends", () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    const well = host.querySelector<HTMLElement>(".captions")!;
    store.goLive();
    store.settings.captionLineCount = 12;
    screen.update();
    expect(well.style.getPropertyValue("--caption-rows")).toBe("6");
    // A trip to Settings and back mid-session builds a new well: same height.
    screen.unmount();
    screen.mount(host);
    expect(host.querySelector<HTMLElement>(".captions")!.style.getPropertyValue("--caption-rows")).toBe("6");
    store.stopLive();
    screen.update();
    expect(host.querySelector<HTMLElement>(".captions")!.style.getPropertyValue("--caption-rows")).toBe("12");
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

// The band and the rail's clock are the console's answer to "is the room
// hearing anything?". They replaced the OUTPUT section's Flowing / Silent
// word (2026-11-13), which measured the same thing and said it in a corner —
// and which could not tell a feed that had died from a preacher who had paused.
describe("Live band health and the rail's shared clock", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const sentence = () => host.querySelector(".band-sentence")!.textContent;
  const band = () => host.querySelector(".statusband")!;

  /// One second of service: the speaker at `dbfs` (null = the meter is not
  /// reporting, as when the console is behind the slides), then the tick.
  const second = (store: AppStore, dbfs: number | null) => {
    vi.setSystemTime(Date.now() + 1000);
    if (dbfs !== null) store.noteInputLevel(dbfs);
    store.sampleActivity();
  };

  /// The state the console spends most of the week in. A console in standby
  /// must not print a health sentence, an empty timeline, or any word that
  /// reads as silence.
  it("shows the route, and no clock, before anything has started", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    screen.update();

    expect(host.querySelector<HTMLElement>(".band-say")!.style.display).toBe("none");
    expect(host.querySelector<HTMLElement>(".route-summary")!.style.display).toBe("");
    expect(host.querySelector<HTMLElement>(".trace-axis")!.style.display).toBe("none");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("standby");
    expect(band().className).toBe("statusband state-idle");
  });

  it("says the language is being spoken while it is", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    for (let i = 0; i < 5; i += 1) {
      channel.lastUtteranceAtMs = Date.now();
      second(store, -20);
    }
    screen.update();

    expect(sentence()).toBe("English is being spoken.");
    expect(band().className).toBe("statusband");
    // Both rows have speech-density bars lit on the clock.
    expect(host.querySelectorAll(".trace-in .bar.lit").length).toBeGreaterThan(0);
    expect(host.querySelectorAll(".feed-row .trace .bar.lit").length).toBeGreaterThan(0);
  });

  // Sound with nothing back is NAMED, not called a failure: a level cannot
  // tell a preacher from a song or an interpreter (review, 2026-11-13).
  it("names a feed the input has out-talked in amber, and writes it down", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 24; i += 1) second(store, -20);
    screen.update();

    expect(sentence()).toMatch(/^English has been quiet for 2\ds, and the input has had sound\.$/);
    expect(band().className).toBe("statusband");
    expect(host.querySelector(".band-say")!.className).toBe("band-say warn");
    // Not ON AIR: the lamp is the largest thing on the band.
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    expect(host.querySelector(".tally")!.className).toBe("tally warn");
    expect(host.querySelector(".feed-row")!.className).toBe("feed-row trace-row warn");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("quiet");
    expect(host.querySelector(".feed-row .trace .gap-warn")).not.toBeNull();
    expect(host.querySelector(".log")!.textContent).toContain(
      "English: quiet while the input has sound",
    );

    // It comes back: the band clears and the log says so.
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    screen.update();
    expect(host.querySelector(".band-say")!.className).toBe("band-say ok");
    expect(host.querySelector(".log")!.textContent).toContain("English: speaking again");
  });

  // RED needs proof. Translated text arriving with no audio behind it is the
  // 2026-08-17 service: healthy captions, a silent house.
  it("turns the band and the tally red when text arrives with no audio", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 7; i += 1) {
      channel.captions.lines = [{ id: 1, text: "word ".repeat(i + 1), isFinal: false }];
      second(store, -20);
    }
    screen.update();

    expect(sentence()).toBe("English is translating, but no audio is coming out.");
    expect(band().className).toBe("statusband failed");
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(host.querySelector(".tally")!.className).toBe("tally danger");
    // A remote page left open across a deploy reads only this.
    expect(store.remoteSnapshot().output.state).toBe("silent");
    expect(store.remoteSnapshot().transport.health?.level).toBe("bad");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("silent");
    expect(host.querySelector(".feed-row .trace .gap")!.className).toBe("gap");
    expect(host.querySelector(".log")!.textContent).toContain(
      "English: translating, but no audio is coming out",
    );
  });

  // Before red, a real silence on the input sets back the progress toward
  // it. It does NOT withdraw an amber already said: the feed has still not
  // answered, and a silent room is not a recovery.
  it("sets back progress toward red after thirty seconds of silence, and keeps the amber", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 100; i += 1) second(store, -20);
    for (let i = 0; i < 35; i += 1) second(store, -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    expect(host.querySelector(".log")!.textContent).not.toContain("speaking again");

    // The hundred seconds before the silence no longer count toward red.
    for (let i = 0; i < 60; i += 1) second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    // The band gives the time since the feed's last audio, which only grows:
    // a count that had been set back would read as the feed partly answering.
    expect(sentence()).toBe("English has been quiet for 3 min, and the input has had sound.");
    // And the verdict is written down once, not on every return.
    expect(host.querySelector(".log")!.textContent!.split("quiet while the input").length).toBe(2);
  });

  // One rule for every feed. A feed that has not spoken yet keeps its amber
  // through the gaps between a song, a reading and a silence — it is never
  // sent back to ON AIR — and reaches red on a real stretch of sound.
  it("holds amber on a feed that has never spoken, and reddens on the sermon", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    second(store, -70);
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 45; i += 1) second(store, -20);
      for (let i = 0; i < 40; i += 1) second(store, -70);
      screen.update();
      expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    }
    expect(sentence()).toBe("English has not spoken yet, and the input has had sound.");
    expect(host.querySelector(".log")!.textContent!.split("quiet while the input").length).toBe(2);

    for (let i = 0; i < 120; i += 1) second(store, i % 10 === 0 ? -70 : -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(sentence()).toBe("English has stayed silent through 2 min of sound on the input.");
  });

  // Before anyone preaches: scattered room noise with long gaps must not add
  // up on a feed that has had nothing to translate.
  it("does not redden a never-spoken feed on scattered pre-service noise", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    for (let i = 0; i < 1200; i += 1) second(store, i % 45 < 5 ? -20 : -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).not.toBe("Silent");
  });

  // On a slowed timer sound and stillness are weighed alike. Counted one per
  // tick against sound's ten, three quiet ticks were three seconds, the
  // set-back never came, and fifteen noises caught across an hour added up
  // to 150 seconds of "sound": a red on a feed with nothing to translate.
  it("sets back on a slowed timer after three quiet ticks, not thirty", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -70);
    const slowTick = (dbfs: number) => {
      vi.setSystemTime(Date.now() + 60_000);
      store.noteInputLevel(dbfs);
      store.sampleActivity();
    };
    for (let i = 0; i < 60; i += 1) slowTick(i % 4 === 0 ? -20 : -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("On air");
    expect(host.querySelector(".log")!.textContent).not.toContain("quiet while");
  });

  it("does not let scattered noise across a long quiet add up to a red", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    // Forty minutes: one loud second, then forty quiet ones, over and over.
    for (let i = 0; i < 2400; i += 1) second(store, i % 41 === 0 ? -20 : -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("On air");
    expect(host.querySelector(".log")!.textContent).not.toContain("silent through");
  });

  // Text ordinarily leads its audio by a moment. On a slowed timer that one
  // observation was weighed as a minute of text with no audio: a false red on
  // the route that is meant to be proof.
  it("counts a caption change as one observation however slow the timer", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -70);
    vi.setSystemTime(Date.now() + 60_000);
    channel.captions.lines = [{ id: 1, text: "A new sentence", isFinal: false }];
    store.noteInputLevel(-70);
    store.sampleActivity();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("On air");
    expect(host.querySelector(".log")!.textContent).not.toContain("no audio is coming out");
  });

  // The guard for a slowed timer (not the measured case for a capturing
  // Chrome tab; see lib/inputProbe): a tick can come once a minute.
  // Counted as one second each, two minutes of sound took two hours there.
  it("weighs a tick by the time it stands for when the browser slows the timer", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    const slowTick = () => {
      vi.setSystemTime(Date.now() + 60_000);
      store.noteInputLevel(-20);
      store.sampleActivity();
    };
    // One loud sample is not a verdict: it heard a fraction of a second.
    slowTick();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("On air");
    slowTick();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    // Red in minutes on a slowed timer, not the two hours a tick-per-second
    // count took.
    for (let i = 0; i < 10; i += 1) slowTick();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
  });

  it("escalates quiet to red at two minutes of input sound, and holds it", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 119; i += 1) second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");

    for (let i = 0; i < 2; i += 1) second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(band().className).toBe("statusband failed");
    expect(sentence()).toBe("English has been silent through 2 min of sound on the input.");
    expect(host.querySelector(".log")!.textContent).toContain(
      "English: silent through two minutes of sound on the input",
    );

    // Five quiet minutes later it is still red: nothing came back.
    for (let i = 0; i < 300; i += 1) second(store, -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(host.querySelector(".log")!.textContent).not.toContain("speaking again");
  });

  // "Two minutes of sound" is a TOTAL. Counted inside the rail's three-minute
  // window it meant two thirds of the last three, and a preacher who pauses
  // never got there.
  it("reaches red on a slowly paced sermon, where sound is half the seconds", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 250; i += 1) second(store, i % 2 === 0 ? -20 : -70);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
  });

  // Feeds reconnect about every ten minutes as a matter of course. A dead
  // feed that reconnects is the same dead feed.
  it("carries a count through a reconnect, and adds nothing during it", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 25; i += 1) second(store, -20);
    channel.state = { kind: "reconnecting", attempt: 1 };
    for (let i = 0; i < 10; i += 1) second(store, -20);
    channel.state = { kind: "live" };
    second(store, -20);
    screen.update();

    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    // 25 before, one after, and none of the ten in between: 94 more reach
    // red, and 93 do not.
    for (let i = 0; i < 93; i += 1) second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Quiet");
    second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(host.querySelector(".log")!.textContent).not.toContain("speaking again");

    // And a red survives one too.
    channel.state = { kind: "reconnecting", attempt: 1 };
    second(store, -20);
    channel.state = { kind: "live" };
    second(store, -20);
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
  });

  // Hold is how an operator tells the console a song is a song.
  it("clears a verdict on a hold, without calling it a recovery", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 125; i += 1) second(store, -20);
    channel.state = { kind: "holding" };
    second(store, -20);
    channel.state = { kind: "live" };
    for (let i = 0; i < 5; i += 1) second(store, -20);
    screen.update();

    expect(host.querySelector(".tally")!.textContent).toBe("On air");
    expect(host.querySelector(".log")!.textContent).not.toContain("speaking again");
  });

  it("holds red through a stretch with no text, and never downgrades it to amber", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    for (let i = 0; i < 7; i += 1) {
      channel.captions.lines = [{ id: 1, text: "word ".repeat(i + 1), isFinal: false }];
      second(store, -20);
    }
    // A four-minute song: sound on the input, no text from the engine.
    for (let i = 0; i < 240; i += 1) second(store, -20);
    screen.update();

    expect(host.querySelector(".tally")!.textContent).toBe("Silent");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("silent");
    expect(host.querySelector(".log")!.textContent).not.toContain("quiet while");
  });

  // The log explains the service afterwards. A feed that stopped being quiet
  // because it FAILED has not recovered.
  it("does not log a recovery for a feed that failed while quiet", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    for (let i = 0; i < 26; i += 1) second(store, -20);
    channel.state = { kind: "failed", message: "gave up" };
    second(store, -20);
    screen.update();

    expect(host.querySelector(".log")!.textContent).not.toContain("speaking again");
  });

  // With nothing measuring, the seconds are not counted for or against a
  // feed and do not disturb what was measured before them. (They are DRAWN
  // the same as a pause: the row has no third state.)
  it("does not let unmeasured seconds rewrite what was measured before them", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    for (let i = 0; i < 5; i += 1) second(store, -20);
    for (let i = 0; i < 60; i += 1) second(store, null);
    screen.update();
    // The speech before the gap is still one unbroken run on the row.
    expect(store.activityRows().speaker).toHaveLength(1);
    expect(host.querySelectorAll(".trace-in .bar.lit").length).toBeGreaterThan(0);
  });

  it("does not call a quiet room a fault", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    // Two minutes of prayer: the meter reads, under the speech level.
    for (let i = 0; i < 120; i += 1) second(store, -70);
    screen.update();

    expect(sentence()).toBe("Waiting for the speaker.");
    expect(band().className).toBe("statusband");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("live");
  });

  it("does not count speech during a hold against the feed", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    second(store, -20);
    channel.state = { kind: "holding" };
    for (let i = 0; i < 60; i += 1) second(store, -20);
    channel.state = { kind: "live" };
    for (let i = 0; i < 5; i += 1) second(store, -20);
    screen.update();

    expect(band().className).toBe("statusband");
    expect(host.querySelector(".feed-row .feed-state")!.textContent).toBe("live");
  });

  /// The console behind the slides: the meter stops reporting, so there is no
  /// speaker to compare against. The band must still name a feed that has been
  /// quiet a long time, as the old readout did, rather than assume a pause.
  it("falls back to the clock when the input is not being measured", () => {
    const { store, channel } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    store.goLive();
    channel.lastUtteranceAtMs = Date.now();
    for (let i = 0; i < 120; i += 1) second(store, null);
    screen.update();

    expect(sentence()).toBe("English has been quiet for 2 min.");
    expect(host.querySelector(".band-say")!.className).toBe("band-say warn");
    expect(host.querySelector(".trace-speaker .trace-age")!.textContent).toBe("—");
  });

  /// Two feeds, one dead. The old readout once summed the counts and took the
  /// newest timestamp, so the healthy feed kept it green for both.
  it("names the feed that has gone quiet instead of averaging it away", () => {
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
    ];
    const feeds: FakeChannel[] = [];
    const store = new AppStore({
      signal: offlineSignal(),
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
    feeds[1]!.lastUtteranceAtMs = Date.now();
    for (let i = 0; i < 30; i += 1) {
      feeds[0]!.lastUtteranceAtMs = Date.now();
      second(store, -20);
    }
    screen.update();

    expect(sentence()).toMatch(/^Russian has been quiet for (2\d|30)s, and the input has had sound\.$/);
    const states = [...host.querySelectorAll(".feed-row .feed-state")].map((n) => n.textContent);
    expect(states).toEqual(["live", "quiet"]);

    // And a feed that gives up outright still turns the whole strip.
    feeds[1]!.state = { kind: "failed", message: "gave up" };
    feeds[1]!.lastError = "gave up";
    feeds[1]!.onChange?.();
    screen.update();
    expect(host.querySelector(".tally")!.textContent).toBe("Failed");
    expect(host.querySelector(".band-error")!.textContent).toBe("Russian: gave up");
    expect(sentence()).toBe("Russian has stopped translating.");
  });
});

// The gate closing over everything the input has ever produced is invisible on
// a pre-gate meter, so the rail says it in words.
// 2026-11-22: Korean stopped while English carried on, and nothing on
// this screen could restart one language.
describe("Live rail per-feed restart", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  const twoFeeds = () => {
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ko", output: "m1" },
    ];
    const feeds: FakeChannel[] = [];
    const store = new AppStore({
      signal: offlineSignal(),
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
    return { store, feeds };
  };
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".feed-row .feed-restart")];

  it("offers nothing to restart in standby", () => {
    const { store } = twoFeeds();
    const screen = new LiveScreen(store);
    screen.mount(host);
    screen.update();
    expect(buttons().map((b) => b.style.display)).toEqual(["none", "none"]);
  });

  it("restarts the language whose tile was pressed, and only that one", () => {
    const { store, feeds } = twoFeeds();
    store.goLive();
    const screen = new LiveScreen(store);
    screen.mount(host);
    screen.update();

    expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual([
      "Restart English",
      "Restart Korean",
    ]);
    const asked = vi.spyOn(store, "restartFeed");
    buttons()[1]!.click();
    expect(feeds.map((f) => f.restarts)).toEqual([0, 1]);
    // With the language the tile was drawn with, so a feed that has shifted
    // position since is not restarted by a press meant for another.
    expect(asked).toHaveBeenCalledWith(1, "ko");
  });

  it("is disabled while that feed is already reconnecting, and only on that tile", () => {
    const { store, feeds } = twoFeeds();
    store.goLive();
    const screen = new LiveScreen(store);
    screen.mount(host);
    feeds[1]!.state = { kind: "reconnecting", attempt: 1 };
    screen.update();
    expect(buttons().map((b) => b.disabled)).toEqual([false, true]);
    // And the greyed one says why.
    expect(buttons()[0]!.title).toContain("Reconnect English only");
    expect(buttons()[1]!.title).toBe("Korean is already connecting.");
    // The other reason a channel declines: an on-request feed left empty.
    feeds[1]!.state = { kind: "live" };
    feeds[1]!.canRestart = false;
    screen.update();
    expect(buttons()[1]!.title).toBe("Nobody is listening to Korean.");
  });

  // A trial is three ten-minute slices and each restart can buy one, so on
  // included time the first press only asks.
  describe("on included time", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const live = () => {
      const made = twoFeeds();
      made.store.goLive();
      vi.spyOn(made.store, "restartSpendsIncludedTime", "get").mockReturnValue(true);
      const screen = new LiveScreen(made.store);
      screen.mount(host);
      screen.update();
      return { ...made, screen };
    };
    const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

    it("asks on the first press and restarts on the second", () => {
      const { feeds } = live();
      buttons()[1]!.click();
      expect(feeds.map((f) => f.restarts)).toEqual([0, 0]);
      expect(buttons().map((b) => b.textContent)).toEqual(["Restart", "Use 10 min?"]);
      expect(buttons()[1]!.title).toBe(
        "Press again to restart Korean. This may use up to 10 minutes of included time.",
      );
      expect(buttons()[1]!.getAttribute("aria-label")).toContain("press again to confirm");

      wait(1000);
      buttons()[1]!.click();
      expect(feeds.map((f) => f.restarts)).toEqual([0, 1]);
      expect(buttons().map((b) => b.textContent)).toEqual(["Restart", "Restart"]);
    });

    it("does not take a double-click for both presses", () => {
      const { feeds } = live();
      buttons()[1]!.click();
      wait(RESTART_CONFIRM_MIN_MS - 1);
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(0);
      expect(buttons()[1]!.textContent).toBe("Use 10 min?");
    });

    it("withdraws the question when it is not answered, and asks again", () => {
      const { feeds, screen } = live();
      buttons()[1]!.click();
      wait(RESTART_CONFIRM_MS + 1);
      screen.update();
      expect(buttons()[1]!.textContent).toBe("Restart");
      // A late press is a first press.
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(0);
      expect(buttons()[1]!.textContent).toBe("Use 10 min?");
    });

    // The redraw that takes the question down is a tick, and ticks stall (a
    // background tab). What the button says is what a press does.
    it.each([900, 60_000])(
      "takes a press while the question is still showing, %d ms past the window",
      (late) => {
        const { feeds } = live();
        buttons()[1]!.click();
        wait(RESTART_CONFIRM_MS + late);
        expect(buttons()[1]!.textContent).toBe("Use 10 min?");
        buttons()[1]!.click();
        expect(feeds[1]!.restarts).toBe(1);
        expect(buttons()[1]!.textContent).toBe("Restart");
      },
    );

    it("offers a retry on a language stuck connecting with nothing left", () => {
      const { store, feeds } = live();
      vi.spyOn(store, "included", "get").mockReturnValue({ seconds: 0, trialAvailable: false });
      feeds[1]!.state = { kind: "connecting" };
      feeds[1]!.canRestart = true; // stuck long enough that the channel allows it
      buttons()[1]!.click();
      expect(buttons()[1]!.textContent).toBe("Retry?");
    });

    it("offers a retry, not a stop, on a language that has already stopped with nothing left", () => {
      const { store, feeds } = live();
      vi.spyOn(store, "included", "get").mockReturnValue({ seconds: 0, trialAvailable: false });
      feeds[1]!.state = { kind: "failed", message: "Included translation time is used up" };
      buttons()[1]!.click();
      expect(buttons()[1]!.textContent).toBe("Retry?");
      expect(buttons()[1]!.title).toBe(
        "Press again to restart Korean. No included time is showing as left: this language probably will not start unless time has been added.",
      );
      wait(1000);
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(1);
    });

    it("does not let a press on one language answer for another", () => {
      const { feeds } = live();
      buttons()[0]!.click();
      wait(1000);
      buttons()[1]!.click();
      expect(feeds.map((f) => f.restarts)).toEqual([0, 0]);
      expect(buttons().map((b) => b.textContent)).toEqual(["Use 10 min?", "Use 10 min?"]);
    });

    it("withdraws the question when the feed starts reconnecting by itself", () => {
      const { feeds, screen } = live();
      buttons()[1]!.click();
      feeds[1]!.state = { kind: "reconnecting", attempt: 1 };
      screen.update();
      expect(buttons()[1]!.textContent).toBe("Restart");
      expect(buttons()[1]!.disabled).toBe(true);
    });

    it("shows what is left when that is less than a slice, and that nothing is", () => {
      const { store, screen, feeds } = live();
      const left = vi.spyOn(store, "included", "get");
      left.mockReturnValue({ seconds: 4 * 60, trialAvailable: false });
      buttons()[1]!.click();
      expect(buttons()[1]!.textContent).toBe("Use 4 min?");
      expect(buttons()[1]!.title).toBe(
        "Press again to restart Korean. This may use the last 4 minutes of included time.",
      );
      // Another feed renews while the question is up: the word follows.
      left.mockReturnValue({ seconds: 0, trialAvailable: false });
      screen.update();
      expect(buttons()[1]!.textContent).toBe("Stop it?");
      expect(buttons()[1]!.title).toBe(
        "Press again to restart Korean. No included time is left: restarting will stop this language unless time has been added.",
      );
      // Shown, not enforced: the reading can be behind.
      wait(1000);
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(1);
    });

    it("does not take a held Enter for the second press", () => {
      live();
      const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, cancelable: true });
      buttons()[1]!.dispatchEvent(held);
      expect(held.defaultPrevented).toBe(true);
      const pressed = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
      buttons()[1]!.dispatchEvent(pressed);
      expect(pressed.defaultPrevented).toBe(false);
    });

    it("withdraws the question when the tile becomes another language", () => {
      const { feeds, screen } = live();
      buttons()[1]!.click();
      feeds[1]!.targetLanguage = "ru";
      screen.update();
      expect(buttons()[1]!.textContent).toBe("Restart");
      wait(1000);
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(0);
    });

    it("withdraws the question when a key is added while it is up", () => {
      const { feeds, store, screen } = live();
      buttons()[1]!.click();
      vi.spyOn(store, "restartSpendsIncludedTime", "get").mockReturnValue(false);
      screen.update();
      expect(buttons()[1]!.textContent).toBe("Restart");
      expect(buttons()[1]!.classList.contains("asking")).toBe(false);
      expect(feeds[1]!.restarts).toBe(0);
    });

    it("restarts on one press once the organization has a key of its own", () => {
      const { feeds, store } = live();
      vi.spyOn(store, "restartSpendsIncludedTime", "get").mockReturnValue(false);
      buttons()[1]!.click();
      expect(feeds[1]!.restarts).toBe(1);
    });
  });
});

describe("Live band remote readout", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  it("says nothing at all when no device is paired", () => {
    // A church that never pairs a device should never read past a line about
    // the feature in a dim room.
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    screen.update();

    const readout = host.querySelector<HTMLElement>(".band-remote")!;
    expect(readout.textContent).toBe("");
    expect(readout.style.display).toBe("none");
  });

  it("names a connected device, because it can hold and end the session", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    Object.defineProperty(store, "remoteCount", { get: () => 1 });
    screen.update();

    const readout = host.querySelector<HTMLElement>(".band-remote")!;
    expect(readout.textContent).toBe("remote");
    expect(readout.style.display).not.toBe("none");
  });

  it("counts them when there is more than one", () => {
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    Object.defineProperty(store, "remoteCount", { get: () => 2 });
    screen.update();

    expect(host.querySelector(".band-remote")!.textContent).toBe("2 remotes");
  });
});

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
    settings.phonesChooseLanguages = true;
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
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

  it("closes the phone room for this session from the Listeners card", () => {
    const store = liveWithExtras();
    const screen = new LiveScreen(store);
    screen.mount(host);
    const button = () =>
      [...host.querySelectorAll<HTMLButtonElement>(".listener-card button")].find((b) =>
        /^Close/.test(b.textContent ?? ""),
      )!;
    expect(store.listenerRoom).not.toBeNull();
    expect(button().style.display).toBe("");
    button().click();
    screen.update();
    expect(store.listenerRoom).toBeNull();
    expect(store.roomClosedThisSession).toBe(true);
    expect(host.textContent).toContain("Closed for this session");
    expect(button().style.display).toBe("none");
    screen.unmount();
  });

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
    // It reports when it last spoke like any feed, but has no row on the
    // speaker's clock: it is not held to the room's speaker.
    expect(rows[1]?.querySelector(".trace-age")?.textContent).toBe("—");
    expect(rows[1]?.querySelector<HTMLElement>(".trace")?.style.visibility).toBe("hidden");
    expect(rows[0]?.querySelector<HTMLElement>(".trace")?.style.visibility).toBe("");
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
    expect(line?.textContent).toContain(`1/${store.onDemandLimit} extra feeds`);
  });
});

// The key-sync block's whole job is telling an operator, in a sentence, where
// this church's keys currently live. The state machine is tested in
// keySync.test.ts; this checks the paragraph an operator actually reads.
describe("SettingsScreen key backup", () => {
  const mount = (): { root: HTMLElement; store: AppStore; screen: SettingsScreen } => {
    const store = new AppStore({
      signal: offlineSignal(),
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

// Pairing lives in Settings on the rule that keeps the listener toggle there:
// a control that can cut a device off mid-service does not belong on the
// operating surface. And revealing the code puts a key that can end a service
// on a screen people project and screen-share, so it sits behind a closed
// disclosure.
describe("SettingsScreen remote control", () => {
  const mounted: SettingsScreen[] = [];
  afterEach(() => {
    for (const screen of mounted.splice(0)) screen.unmount();
    vi.useRealTimers();
  });
  const mount = (): { root: HTMLElement; store: AppStore; screen: SettingsScreen } => {
    const store = new AppStore({
      settings: new Settings(fakeStorage()),
      audioElement: document.createElement("audio"),
      signal: offlineSignal(),
    });
    const screen = new SettingsScreen(store);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    mounted.push(screen);
    return { root, store, screen };
  };

  const code = (root: HTMLElement) => root.querySelector<HTMLElement>(".pairing-code")!;
  const reveal = (root: HTMLElement) =>
    root.querySelector<HTMLButtonElement>(".pairing-reveal-button")!;

  // Always on since 2026-12-11: no switch, and the code is on the page —
  // blurred until somebody clicks it.
  it("shows the pairing code blurred, with no switch to turn it on", () => {
    const { root, store } = mount();
    expect(root.querySelector("#settings-remote input[type=checkbox]")).toBeNull();
    expect(code(root).classList.contains("is-blurred")).toBe(true);
    expect(code(root).getAttribute("aria-hidden")).toBe("true");
    expect(reveal(root).style.display).toBe("");
    // The manual fallback carries the same link, with the key in the fragment
    // so it never reaches the server.
    const manual = root.querySelector(".pairing-code .mono-line")!.textContent ?? "";
    expect(manual).toContain("/remote#r=");
    expect(manual).toContain(store.settings.remoteKey);
  });

  it("un-blurs on a click and blurs itself again a few seconds later", () => {
    vi.useFakeTimers();
    const { root } = mount();
    reveal(root).click();
    expect(code(root).classList.contains("is-blurred")).toBe(false);
    expect(code(root).hasAttribute("aria-hidden")).toBe(false);
    expect(reveal(root).style.display).toBe("none");
    vi.advanceTimersByTime(PAIRING_SHOWN_MS - 1);
    expect(code(root).classList.contains("is-blurred")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(code(root).classList.contains("is-blurred")).toBe(true);
    expect(reveal(root).style.display).toBe("");
  });

  it("says whether a device is connected, and tells apart a room that never opened", () => {
    const { root, store, screen } = mount();
    const status = root
      .querySelector("#settings-remote .pairing-body")!
      .parentElement!.querySelector(".hint")!;
    let room: string | null = null;
    Object.defineProperty(store, "remoteRoom", { get: () => room });
    screen.update();
    // An honest gap: "no device has connected" and "the room never opened" are
    // not the same news.
    expect(status.textContent).toContain("Opening the control room");

    room = "ABC345";
    screen.update();
    expect(status.textContent).toContain("No device connected");

    Object.defineProperty(store, "remoteCount", { get: () => 1 });
    screen.update();
    expect(status.textContent).toBe("1 device connected.");
  });

  it("mints a new code when devices are unpaired, redraws it, and hides it", () => {
    const { root, store, screen } = mount();
    reveal(root).click();
    const before = root.querySelector(".pairing-code .mono-line")!.textContent;
    const key = store.settings.remoteKey;

    const unpair = [...root.querySelectorAll<HTMLButtonElement>(".pairing-body button")].find((b) =>
      b.textContent?.includes("Unpair"),
    )!;
    unpair.click();
    screen.update();

    expect(store.settings.remoteKey).not.toBe(key);
    // The drawn code is stale in the one way that matters — it encodes a key
    // nothing accepts — so it must not still be on screen.
    expect(root.querySelector(".pairing-code .mono-line")!.textContent).not.toBe(before);
    expect(code(root).classList.contains("is-blurred")).toBe(true);
    expect(store.errorLog.entries.some((e) => e.message.includes("unpaired"))).toBe(true);
  });
});

describe("SetupScreen billing during a session", () => {
  const BILLING = {
    plan: null,
    status: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    passUntil: null,
    hasCustomer: true,
    roomAccess: false,
    paidAccess: false,
  };
  const buttons = (root: HTMLElement, label: RegExp) =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => label.test(b.textContent ?? ""));

  /// Paying happens on Stripe's pages, which takes the tab. Sign out is locked
  /// for the same reason; a 402 mid-service is exactly when an operator would
  /// reach for these.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sells nothing while billing is off, the default, and keeps Manage billing for a Stripe customer", async () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "");
    const { SetupScreen } = await import("./setupScreen");
    for (const hasCustomer of [false, true]) {
      const { store } = makeStore();
      (store.account as unknown as { state: unknown }).state = {
        kind: "signed-in",
        church: { id: "c1", name: "Test", billing: { ...BILLING, hasCustomer } },
        email: "a@b.c",
      };
      const screen = new SetupScreen(store);
      const root = document.createElement("div");
      document.body.append(root);
      screen.mount(root);
      screen.update();
      const shown = buttons(root, /choose a plan|add hours|manage billing|event pass/i)
        .filter((b) => !b.closest<HTMLElement>("[style*='display: none']"))
        .map((b) => b.textContent?.trim());
      expect(shown).toEqual(hasCustomer ? ["Manage billing"] : []);
      root.remove();
    }
  });

  it("never calls a still-billed subscription free while billing is off", async () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "");
    const { SetupScreen } = await import("./setupScreen");
    const { store } = makeStore();
    (store.account as unknown as { state: unknown }).state = {
      kind: "signed-in",
      church: { id: "c1", name: "Test", billing: { ...BILLING, plan: "byok", status: "active", hasCustomer: true } },
      email: "a@b.c",
    };
    const screen = new SetupScreen(store);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    expect(root.textContent).toContain("Your earlier subscription is still active");
    expect(root.textContent).not.toContain("Free to use here");
    root.remove();
  });

  it("locks the buttons that leave for Stripe while a session is open", async () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "true");
    const { store } = makeStore();
    (store.account as unknown as { state: unknown }).state = {
      kind: "signed-in",
      church: { id: "c1", name: "Test", billing: BILLING },
      email: "a@b.c",
    };
    const { SetupScreen } = await import("./setupScreen");
    const screen = new SetupScreen(store);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    const billing = () => buttons(root, /choose a plan|add hours|manage billing|event pass/i);
    expect(billing().length).toBeGreaterThan(0);
    expect(billing().every((b) => !b.disabled)).toBe(true);

    store.goLive();
    expect(store.sessionOpen).toBe(true);
    screen.update();
    expect(billing().every((b) => b.disabled && b.title === "End the session to open billing")).toBe(true);
    root.remove();
  });
});

describe("SettingsScreen permanent room code", () => {
  type Answer = "bound" | "taken" | "in_use" | "disputed" | "unknown";
  const mount = (answer?: (code: string) => Promise<Answer>) => {
    const store = new AppStore({
      settings: new Settings(fakeStorage()),
      audioElement: document.createElement("audio"),
      signal: offlineSignal(),
    });
    const asked: [string, boolean][] = [];
    if (answer) {
      (store.account as unknown as { state: unknown }).state = {
        kind: "signed-in",
        church: { id: "c1", name: "Test" },
        email: "a@b.c",
      };
      store.bindRoomCode = async (code, inUse) => {
        asked.push([code, inUse]);
        return answer(code);
      };
    }
    const screen = new SettingsScreen(store);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    const input = root.querySelector<HTMLInputElement>("#settings-phones .room-code-row input")!;
    const error = () => root.querySelector<HTMLElement>("#settings-phones .room-code-row + .hint-warn")!.textContent;
    const type = async (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("change"));
      await new Promise((r) => setTimeout(r, 0));
    };
    return { store, input, error, type, asked };
  };

  it("saves a code this organization now holds, recorded as typed rather than used", async () => {
    const { store, type, error, asked } = mount(async () => "bound");
    await type("j4k7pq");
    expect(asked).toEqual([["J4K7PQ", false]]);
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
    expect(error()).toBe("");
  });

  // Before anyone prints a sign with it, not at the first service.
  it("refuses a code another organization holds, and keeps the one already saved", async () => {
    const { store, input, type, error } = mount(async (code) => (code === "J4K7PQ" ? "taken" : "bound"));
    await type("ABCDEF");
    await type("J4K7PQ");
    expect(store.settings.fixedRoomCode).toBe("ABCDEF");
    expect(input.value).toBe("ABCDEF");
    expect(error()).toContain("J4K7PQ belongs to another organization");
    expect(error()).toContain(CONTACT_EMAIL);
    // And the message goes once a usable code is chosen.
    await type("ABCDEG");
    expect(error()).toBe("");
  });

  it("refuses a code another console is using right now", async () => {
    const { store, type, error } = mount(async () => "in_use");
    await type("J4K7PQ");
    expect(store.settings.fixedRoomCode).toBeNull();
    expect(error()).toContain("J4K7PQ is in use by another console");
    // Not "right now" alone: the server also refuses a code used earlier today.
    expect(error()).toContain("earlier today");
  });

  // A code several organizations had saved before codes were recorded. It
  // works as it always did, so it is saved — and the operator is told it is
  // not theirs alone yet, rather than that it "belongs to another organization".
  it("saves a disputed code and says it is not reserved yet", async () => {
    const { store, type, error } = mount(async () => "disputed");
    await type("J4K7PQ");
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
    expect(error()).toContain("not reserved for yours yet");
    expect(error()).toContain(CONTACT_EMAIL);
  });

  // Offline must not block Settings, but this is the moment before a sign is
  // printed: the operator is told the code was not checked, and what will.
  it("saves a code nobody could check, and says so", async () => {
    const { store, type, error } = mount(async () => "unknown");
    await type("J4K7PQ");
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
    expect(error()).toContain("could not check");
    expect(error()).toContain("before printing");
  });

  it("says it is checking while the answer is on its way, and saves nothing yet", async () => {
    let answer!: (a: Answer) => void;
    const { store, input, type, error } = mount(() => new Promise((r) => (answer = r)));
    await type("J4K7PQ");
    expect(error()).toBe("Checking J4K7PQ…");
    expect(store.settings.fixedRoomCode).toBeNull();
    answer("bound");
    await new Promise((r) => setTimeout(r, 0));
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
    expect(input.value).toBe("J4K7PQ");
    expect(error()).toBe("");
  });

  it("asks nothing to clear the code or reject a typo", async () => {
    const { store, type, error, asked } = mount(async () => "bound");
    await type("J4K7PQ");
    await type("J4K7O0");
    expect(error()).toContain("Not a usable code");
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
    await type("");
    expect(store.settings.fixedRoomCode).toBeNull();
    expect(asked).toEqual([["J4K7PQ", false]]);
  });

  it("drops a slow answer about a code that has since been typed over", async () => {
    const pending: ((a: Answer) => void)[] = [];
    const { store, input, type, error } = mount((code) =>
      code === "J4K7PQ" ? new Promise((r) => pending.push(r)) : Promise.resolve("bound"),
    );
    await type("J4K7PQ");
    await type("ABCDEF");
    pending[0]!("taken");
    await new Promise((r) => setTimeout(r, 0));
    expect(store.settings.fixedRoomCode).toBe("ABCDEF");
    expect(input.value).toBe("ABCDEF");
    expect(error()).toBe("");
  });

  it("saves at once on a console with no account", async () => {
    const { store, input } = mount();
    input.value = "J4K7PQ";
    input.dispatchEvent(new Event("change"));
    expect(store.settings.fixedRoomCode).toBe("J4K7PQ");
  });
});

describe("AppStore.bindRoomCode", () => {
  const make = (respond: (body: Record<string, unknown>) => { status: number; body: unknown }) => {
    const sent: Record<string, unknown>[] = [];
    const signal = new SignalClient(
      "/api/signal",
      async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push(body);
        const answer = respond(body);
        return {
          ok: answer.status < 400,
          status: answer.status,
          headers: new Headers(),
          json: async () => answer.body,
        } as unknown as Response;
      },
      () => "header.payload.signature",
    );
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    const store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      signal,
      createChannel: () => new FakeChannel(),
    });
    const signIn = () =>
      ((store.account as unknown as { state: unknown }).state = {
        kind: "signed-in",
        church: { id: "c1", name: "Test" },
        email: "a@b.c",
      });
    return { store, sent, signIn };
  };

  it("asks the server, as this organization and this console, and reads each answer", async () => {
    vi.stubGlobal("localStorage", fakeStorage());
    let answer = { status: 200, body: { bound: true } as unknown };
    const { store, sent, signIn } = make(() => answer);
    // Nobody to bind the code to: nothing is asked.
    expect(await store.bindRoomCode("J4K7PQ", false)).toBe("unknown");
    expect(sent).toHaveLength(0);
    signIn();

    expect(await store.bindRoomCode("J4K7PQ", true)).toBe("bound");
    expect(sent[0]).toMatchObject({ action: "bind-room", room: "J4K7PQ", church: "c1", inUse: true, auth: "header.payload.signature" });
    expect(String(sent[0]!["host"])).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    // Settings does not keep a secret for a code it only asked about...
    expect(localStorage.getItem("clt.roomHost.J4K7PQ")).toBeNull();
    // ...but presents the one a session kept, so the server sees one console.
    localStorage.setItem("clt.roomHost.J4K7PQ", "k".repeat(32));
    await store.bindRoomCode("J4K7PQ", false);
    expect(sent[1]!["host"]).toBe("k".repeat(32));
    // And a running session's own secret when it is the one asking.
    await store.bindRoomCode("J4K7PQ", true, "s".repeat(32));
    expect(sent[2]!["host"]).toBe("s".repeat(32));
    vi.unstubAllGlobals();

    answer = { status: 200, body: { bound: false } };
    expect(await store.bindRoomCode("J4K7PQ", false)).toBe("unknown");
    answer = { status: 200, body: { bound: false, disputed: true } };
    expect(await store.bindRoomCode("J4K7PQ", false)).toBe("disputed");
    answer = { status: 409, body: { error: "room_bound" } };
    expect(await store.bindRoomCode("J4K7PQ", false)).toBe("taken");
    answer = { status: 409, body: { error: "room_taken" } };
    expect(await store.bindRoomCode("J4K7PQ", false)).toBe("in_use");
    // A server from before bindings, a store blip, a lapsed sign-in: not "taken".
    for (const other of [
      { status: 400, body: { error: "bad_action" } },
      { status: 502, body: { error: "store_error" } },
      { status: 401, body: { error: "not_signed_in" } },
    ]) {
      answer = other;
      expect(await store.bindRoomCode("J4K7PQ", false)).toBe("unknown");
    }
  });

  // The session records its permanent code once it holds the room, and the
  // answer is the only way an operator learns the code on their sign is not
  // reserved for them — so it is said in the event log, not thrown away.
  it("says in the event log when a session's code could not be reserved, and nothing when it was", async () => {
    const open = async (bindAnswer: { status: number; body: unknown }) => {
      const { store, sent, signIn } = make((body) =>
        body["action"] === "bind-room"
          ? bindAnswer
          : { status: 200, body: body["action"] === "pull-offers" ? { offers: [] } : { ok: true } },
      );
      signIn();
      store.settings.fixedRoomCode = "J4K7PQ";
      store.goLive();
      store.startListeners();
      await new Promise((r) => setTimeout(r, 20));
      const log = store.errorLog.entries.map((e) => e.message).join(" | ");
      store.stopListeners();
      return { log, sent };
    };

    const disputed = await open({ status: 200, body: { bound: false, disputed: true } });
    expect(disputed.log).toContain("room code J4K7PQ is not reserved for this organization");
    expect(disputed.log).toContain(CONTACT_EMAIL);
    // Asked after the claim, as in use, with the secret the claim used.
    const actions = disputed.sent.map((b) => b["action"]);
    expect(actions.indexOf("claim-room")).toBeLessThan(actions.indexOf("bind-room"));
    const claimed = disputed.sent.find((b) => b["action"] === "claim-room")!;
    const bound = disputed.sent.find((b) => b["action"] === "bind-room")!;
    expect(bound).toMatchObject({ room: "J4K7PQ", inUse: true, church: "c1", host: claimed["host"] });

    const unknown = await open({ status: 200, body: { bound: false } });
    expect(unknown.log).toContain("could not confirm that room code J4K7PQ is reserved");

    // A different console used this unbound code recently: the one hint an
    // operator gets that somebody else may be sitting on their sign's code.
    const inUse = await open({ status: 409, body: { error: "room_taken" } });
    expect(inUse.log).toContain("room code J4K7PQ was used by a different console");
    expect(inUse.log).toContain(CONTACT_EMAIL);

    const fine = await open({ status: 200, body: { bound: true } });
    expect(fine.log).not.toContain("reserved");
  });
});

describe("Live rail — past sessions in the event log's well", () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.replaceChildren(host);
  });

  const SESSION = {
    id: "s1",
    startedAtMs: new Date(2026, 10, 22, 10, 2).getTime(),
    endedAtMs: new Date(2026, 10, 22, 11, 34).getTime(),
    lines: 142,
    errors: 3,
  };

  function rig(options: { signedIn?: boolean } = {}) {
    const { store } = makeStore();
    const reads = {
      sessions: (async () => [SESSION]) as () => Promise<(typeof SESSION)[] | null>,
      lines: (async () => ({
        truncated: false,
        lines: [
          { atMs: SESSION.startedAtMs, kind: "state" as const, message: "session started: Korean, English — own key, console 1.7" },
          { atMs: SESSION.startedAtMs + 60_000, kind: "error" as const, message: "Korean: stalled" },
        ],
      })) as () => Promise<{
        lines: { atMs: number; kind: "state" | "error" | "device"; message: string }[];
        truncated: boolean;
      } | null>,
    };
    store.account.pastSessions = () => reads.sessions();
    store.account.sessionLines = () => reads.lines();
    if (options.signedIn !== false) {
      store.account.state = { kind: "signed-in", church: { id: "c1", name: "Example Church" }, email: "operator@example.org" };
    }
    const screen = new LiveScreen(store);
    screen.mount(host);
    screen.update();
    const button = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>(".log-head button")].find((b) => b.textContent === label)!;
    const shown = (label: string) => button(label).style.display !== "none";
    const title = () => host.querySelector(".log-head .silkscreen")!.textContent;
    const past = () => host.querySelector<HTMLElement>(".log-past")!;
    const live = () => host.querySelector<HTMLElement>(".log:not(.log-past)")!;
    const settled = () => new Promise((r) => setTimeout(r, 0));
    return { store, screen, reads, button, shown, title, past, live, settled };
  }

  it("is not offered to a console with no account signed in", () => {
    const { shown } = rig({ signedIn: false });
    expect(shown("Past sessions")).toBe(false);
    expect(shown("Live log")).toBe(false);
    expect(shown("Clear")).toBe(true);
  });

  it("lists the organization's sessions in place of the live log, and opens one", async () => {
    const { button, shown, title, past, live, settled } = rig();
    expect(shown("Past sessions")).toBe(true);

    button("Past sessions").click();
    expect(past().textContent).toBe("Reading…");
    await settled();
    expect(title()).toBe("Event log · past sessions");
    expect(live().style.display).toBe("none");
    expect(past().style.display).toBe("");
    expect(shown("Clear")).toBe(false);
    expect(shown("Live log")).toBe(true);
    const row = past().querySelector<HTMLButtonElement>("button.log-session")!;
    expect(row.textContent).toBe("Sun 22 Nov10:02–11:34142 lines, 3 errors");

    row.click();
    await settled();
    expect(title()).toBe("Event log · Sun 22 Nov 10:02–11:34");
    const rows = [...past().querySelectorAll(".log-row")];
    expect(rows.map((r) => r.className)).toEqual(["log-row state", "log-row error"]);
    expect(rows[1]!.textContent).toContain("Korean: stalled");
    // Back to the list from an open session, and back to the live log from either.
    expect(shown("Past sessions")).toBe(true);

    button("Live log").click();
    expect(title()).toBe("Event log");
    expect(live().style.display).toBe("");
    expect(past().style.display).toBe("none");
    expect(past().childElementCount).toBe(0);
    expect(shown("Clear")).toBe(true);
  });

  it("keeps writing the live log underneath while a past session is open", async () => {
    const { store, screen, button, live, settled } = rig();
    button("Past sessions").click();
    await settled();
    store.errorLog.record(Date.now(), "error", "happening now");
    screen.update();
    expect(live().textContent).toContain("happening now");
    button("Live log").click();
    expect(live().style.display).toBe("");
  });

  it("says when it could not read, and when there is nothing yet — never one for the other", async () => {
    const { reads, button, shown, past, settled, screen, store } = rig();
    reads.sessions = async () => null;
    button("Past sessions").click();
    await settled();
    expect(past().textContent).toBe("Past sessions could not be read. Check the connection and try again.");
    expect(shown("Past sessions")).toBe(true); // the way to try again
    // And it stays: a live service redraws this screen every second.
    store.errorLog.record(Date.now(), "state", "something else happened");
    screen.update();
    expect(shown("Past sessions")).toBe(true);

    reads.sessions = async () => [];
    button("Past sessions").click();
    await settled();
    expect(past().textContent).toBe("No sessions stored yet. Each session is kept here once it has run.");

    reads.sessions = async () => [SESSION];
    reads.lines = async () => null;
    button("Live log").click();
    button("Past sessions").click();
    await settled();
    past().querySelector<HTMLButtonElement>("button.log-session")!.click();
    await settled();
    expect(past().textContent).toBe("This session could not be read. Check the connection and try again.");
  });

  it("says so when a session has more lines than it can show", async () => {
    const { reads, button, past, settled } = rig();
    reads.lines = async () => ({
      truncated: true,
      lines: [{ atMs: SESSION.startedAtMs, kind: "state", message: "session started" }],
    });
    button("Past sessions").click();
    await settled();
    past().querySelector<HTMLButtonElement>("button.log-session")!.click();
    await settled();
    const rows = [...past().querySelectorAll(".log-row")];
    expect(rows.at(-1)!.textContent).toBe("Only the first 1 lines are shown. This session has more.");
    expect(rows.at(-1)!.className).toBe("log-row device");
  });

  it("throws away an answer that arrives after the operator went back to the live log", async () => {
    const { reads, button, title, past } = rig();
    let answer: (sessions: (typeof SESSION)[]) => void = () => {};
    reads.sessions = () => new Promise((r) => (answer = r));
    button("Past sessions").click();
    button("Live log").click();
    answer([SESSION]);
    await new Promise((r) => setTimeout(r, 0));
    expect(title()).toBe("Event log");
    expect(past().childElementCount).toBe(0);
  });

  it("returns to the live log if the account goes while past sessions are open", async () => {
    const { store, screen, button, title, live, shown, settled } = rig();
    button("Past sessions").click();
    await settled();
    store.account.state = { kind: "signed-out" };
    screen.update();
    expect(title()).toBe("Event log");
    expect(live().style.display).toBe("");
    expect(shown("Past sessions")).toBe(false);
  });
});

describe("SettingsScreen translation model", () => {
  const mount = (): { root: HTMLElement; store: AppStore; screen: SettingsScreen } => {
    const store = new AppStore({
      signal: offlineSignal(),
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

  const modelSelect = (root: HTMLElement): HTMLSelectElement => {
    const label = [...root.querySelectorAll("label")].find((node) => node.textContent === "Translation model");
    const select = label?.closest(".field")?.querySelector("select");
    if (!select) throw new Error("translation model select missing");
    return select;
  };

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("shows Gemini 4 as the default when nothing is saved, and keeps an explicit 3.5", () => {
    const { root, store, screen } = mount();
    const select = modelSelect(root);
    expect(select.value).toBe("models/gemini-4-live-translate");
    expect(select.selectedOptions[0]?.textContent).toBe("Gemini 4 Live Translate (default)");
    expect([...select.options].map((option) => option.value)).toEqual([
      "models/gemini-3.5-live-translate-preview",
      "models/gemini-4-live-translate",
    ]);
    select.value = "models/gemini-3.5-live-translate-preview";
    select.dispatchEvent(new Event("change"));
    expect(store.settings.geminiLiveModel).toBe("models/gemini-3.5-live-translate-preview");
    screen.update();
    expect(modelSelect(root).value).toBe("models/gemini-3.5-live-translate-preview");
  });

  it("saves a chosen model and leaves an unknown stored id untouched", () => {
    const { root, store, screen } = mount();
    const select = modelSelect(root);
    select.value = "models/gemini-4-live-translate";
    select.dispatchEvent(new Event("change"));
    expect(store.settings.geminiLiveModel).toBe("models/gemini-4-live-translate");

    store.settings.storage.setItem("geminiLiveModel", "models/gemini-9-live-translate");
    screen.update();
    expect(modelSelect(root).value).toBe("models/gemini-4-live-translate");
    expect(store.settings.storage.getItem("geminiLiveModel")).toBe("models/gemini-9-live-translate");
  });
});

describe("SettingsScreen room languages", () => {
  let mounted: SettingsScreen[] = [];
  const mount = (): { root: HTMLElement; store: AppStore; screen: SettingsScreen } => {
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    const channel = new FakeChannel();
    const store = new AppStore({
      signal: offlineSignal(),
      settings,
      audioElement: document.createElement("audio"),
      createChannel: () => channel,
    });
    const screen = new SettingsScreen(store);
    mounted.push(screen);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    return { root, store, screen };
  };

  const field = (root: HTMLElement): HTMLElement => {
    const label = [...root.querySelectorAll("label")].find(
      (node) => node.textContent === "Room languages (optional)",
    );
    const wrap = label?.closest(".field");
    if (!wrap) throw new Error("room languages field missing");
    return wrap as HTMLElement;
  };

  afterEach(() => {
    for (const screen of mounted) screen.unmount();
    mounted = [];
    document.body.replaceChildren();
  });

  const shown = (root: HTMLElement) =>
    [...field(root).querySelectorAll<HTMLElement>(".room-lang-row")].filter((r) => r.style.display !== "none");
  const picker = (root: HTMLElement, i: number) => shown(root)[i]!.querySelector("select")!;
  const pick = (root: HTMLElement, screen: SettingsScreen, i: number, code: string) => {
    picker(root, i).value = code;
    picker(root, i).dispatchEvent(new Event("change"));
    screen.update();
  };
  const remove = (root: HTMLElement, screen: SettingsScreen, i: number) => {
    shown(root)[i]!.querySelector("button")!.click();
    screen.update();
  };

  it("starts on Auto-detect, adds up to three languages, edits, and removes them cleanly", () => {
    const { root, store, screen } = mount();
    expect(shown(root)).toHaveLength(1);
    expect(picker(root, 0).selectedOptions[0]?.textContent).toBe("Auto-detect");
    expect(shown(root)[0]!.querySelector("button")!.style.display).toBe("none");

    pick(root, screen, 0, "et");
    expect(store.settings.roomLanguages).toEqual(["et"]);
    expect(shown(root)).toHaveLength(2);
    expect(picker(root, 1).selectedOptions[0]?.textContent).toBe("Add another language…");
    expect([...picker(root, 1).options].find((o) => o.value === "et")?.disabled).toBe(true);

    pick(root, screen, 1, "ru");
    expect([...picker(root, 0).options].find((o) => o.value === "ru")?.disabled).toBe(true);
    pick(root, screen, 2, "en");
    expect(store.settings.roomLanguages).toEqual(["et", "ru", "en"]);
    expect(shown(root)).toHaveLength(3);
    pick(root, screen, 2, "de");
    expect(store.settings.roomLanguages).toEqual(["et", "ru", "de"]);

    remove(root, screen, 0);
    expect(store.settings.roomLanguages).toEqual(["ru", "de"]);
    expect(picker(root, 2).value).toBe("");
    remove(root, screen, 0);
    remove(root, screen, 0);
    expect(store.settings.roomLanguages).toEqual([]);
    expect(shown(root)).toHaveLength(1);
    expect(picker(root, 0).selectedOptions[0]?.textContent).toBe("Auto-detect");
  });

  // Typing on a closed select fires change at the first matching letter.
  it("corrects one slot while a language is typed, instead of adding each match", () => {
    const { root, store, screen } = mount();
    const typed = picker(root, 0);
    typed.focus();
    for (const code of ["en", "es", "et"]) pick(root, screen, 0, code);
    expect(store.settings.roomLanguages).toEqual(["et"]);
    expect(document.activeElement).toBe(typed);
  });

  it("keeps focus in the field through adding the last language and removing", () => {
    const { root, store, screen } = mount();
    store.settings.roomLanguages = ["et", "ru"];
    screen.update();
    const third = picker(root, 2);
    third.focus();
    pick(root, screen, 2, "fi");
    expect(document.activeElement).toBe(third);
    remove(root, screen, 2);
    expect(document.activeElement).toBe(third);
    remove(root, screen, 0);
    remove(root, screen, 0);
    expect(document.activeElement).toBe(picker(root, 0));
  });

  it("preserves unknown synced codes as disabled options without rewriting storage", () => {
    const { root, store, screen } = mount();
    store.settings.storage.setItem("roomLanguages", JSON.stringify(["xx", "et"]));
    screen.update();
    const select = field(root).querySelectorAll<HTMLSelectElement>(".room-lang-row select")[0]!;
    expect(select.value).toBe("xx");
    expect([...select.options].find((o) => o.value === "xx")?.disabled).toBe(true);
    expect([...select.options].find((o) => o.value === "xx")?.textContent).toBe(
      "xx — not available in this build",
    );
    expect(JSON.parse(store.settings.storage.getItem("roomLanguages")!)).toEqual(["xx", "et"]);
  });

  it("disables controls while live and rebuilds rows cleanly after unmount", () => {
    const { root, store, screen } = mount();
    store.settings.roomLanguages = ["et"];
    screen.update();
    store.goLive();
    screen.update();
    const wrap = field(root);
    expect(wrap.querySelector<HTMLSelectElement>(".room-lang-row select")!.disabled).toBe(true);
    expect(wrap.querySelector<HTMLButtonElement>(".room-lang-row button")!.disabled).toBe(true);
    expect(picker(root, 1).disabled).toBe(true);

    screen.unmount();
    screen.mount(root);
    expect(shown(root)).toHaveLength(2);
    expect(picker(root, 0).value).toBe("et");
    store.stopLive();
  });
});

describe("LiveScreen source readout with room languages", () => {
  it("shows auto-detected by default, displays hints, and holds the snapshot while live", () => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const { store } = makeStore();
    const screen = new LiveScreen(store);
    screen.mount(host);
    expect(host.querySelector(".route-summary")?.textContent).toContain("source auto-detected");

    store.settings.roomLanguages = ["et", "ru"];
    screen.update();
    expect(host.querySelector(".route-summary")?.textContent).toContain("source Estonian + Russian (hint)");

    store.goLive();
    store.settings.roomLanguages = ["en"];
    screen.update();
    expect(host.querySelector(".band-facts")?.textContent).toContain("source Estonian + Russian (hint)");

    store.stopLive();
    screen.update();
    expect(host.querySelector(".route-summary")?.textContent).toContain("source English (hint)");
    screen.unmount();
  });
});

// Regrouped 2026-12-11 by the job an operator comes to do, with the long
// explanations folded behind "More". The facts a church may have promised
// someone — where audio goes, who is billed, where the key lives — stay in
// the short lines, outside any disclosure.
describe("SettingsScreen layout", () => {
  // Unmounted after each test, so no screen's window listeners outlive it.
  let mounted: SettingsScreen[] = [];
  const mount = (): HTMLElement => {
    const store = new AppStore({
      signal: offlineSignal(),
      settings: new Settings(fakeStorage()),
      audioElement: document.createElement("audio"),
    });
    const screen = new SettingsScreen(store);
    mounted.push(screen);
    const root = document.createElement("div");
    document.body.append(root);
    screen.mount(root);
    screen.update();
    return root;
  };

  afterEach(() => {
    for (const screen of mounted) screen.unmount();
    mounted = [];
    document.body.replaceChildren();
  });

  it("lists its sections in order, and the index points at each", () => {
    const root = mount();
    const stamps = [...root.querySelectorAll(".settings-section > .settings-heading")].map((s) => s.textContent);
    expect(stamps).toEqual(["Account & key", "Languages", "Sound", "Phones & QR code", "Remote control", "Transcripts"]);
    const links = [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")];
    expect(links.map((a) => a.textContent)).toEqual(stamps);
    for (const a of links) expect(root.querySelector(a.getAttribute("href")!)).not.toBeNull();
  });

  it("marks exactly one index entry as the section in view, and moves it on click", () => {
    const root = mount();
    const links = [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")];
    expect(links.filter((a) => a.hasAttribute("aria-current"))).toHaveLength(1);
    links[3]!.click();
    expect(links.map((a) => a.hasAttribute("aria-current"))).toEqual([false, false, false, true, false, false]);
  });

  it("holds a clicked entry through the scroll it causes, and moves focus to the section", async () => {
    const root = mount();
    const links = [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")];
    links[3]!.click();
    const phones = root.querySelector<HTMLElement>("#settings-phones")!;
    expect(document.activeElement).toBe(phones);
    expect(phones.getAttribute("tabindex")).toBe("-1");
    expect(document.getElementById(phones.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Phones & QR code",
    );
    window.dispatchEvent(new Event("scroll"));
    await new Promise((r) => setTimeout(r, 50));
    expect(links[3]!.hasAttribute("aria-current")).toBe(true);
  });

  describe("index with real geometry", () => {
    // jsdom lays nothing out, so each section's top is set by hand and the
    // page is made scrollable.
    const tops = new Map<string, number>();
    let atBottom = false;
    const place = (root: HTMLElement): void => {
      for (const s of root.querySelectorAll<HTMLElement>(".settings-section")) {
        s.getBoundingClientRect = () => {
          const top = tops.get(s.id) ?? 0;
          return { top, bottom: top + 400 } as DOMRect;
        };
      }
    };
    let scrollYDescriptor: PropertyDescriptor | undefined;
    beforeEach(() => {
      tops.clear();
      atBottom = false;
      scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY");
      Object.defineProperty(document.documentElement, "scrollHeight", {
        configurable: true,
        get: () => 4000,
      });
      Object.defineProperty(window, "scrollY", {
        configurable: true,
        get: () => (atBottom ? 4000 - window.innerHeight : 1000),
      });
    });
    afterEach(() => {
      delete (document.documentElement as unknown as Record<string, unknown>).scrollHeight;
      if (scrollYDescriptor) Object.defineProperty(window, "scrollY", scrollYDescriptor);
      else delete (window as unknown as Record<string, unknown>).scrollY;
    });
    const current = (root: HTMLElement) =>
      root.querySelector(".settings-index a[aria-current]")?.textContent;
    // Phones cannot reach the top: the page bottoms out with it mid-screen.
    const bottomedOut = (): void => {
      atBottom = true;
      tops.set("settings-account", -2400);
      tops.set("settings-languages", -1800);
      tops.set("settings-sound", -300);
      tops.set("settings-phones", 300);
      tops.set("settings-remote", 600);
      tops.set("settings-transcripts", 800);
    };
    const settle = () => new Promise((r) => setTimeout(r, 200));

    it("keeps a clicked section that cannot reach the top marked at the page's bottom", async () => {
      const root = mount();
      place(root);
      [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")][3]!.click();
      bottomedOut();
      window.dispatchEvent(new Event("scrollend"));
      expect(current(root)).toBe("Phones & QR code");
      // Another scroll event at the bottom (a wheel tick that cannot move it).
      window.dispatchEvent(new Event("scroll"));
      await settle();
      expect(current(root)).toBe("Phones & QR code");
    });

    it("marks the last section at the bottom when nothing was clicked", async () => {
      const root = mount();
      place(root);
      bottomedOut();
      window.dispatchEvent(new Event("scroll"));
      await settle();
      expect(current(root)).toBe("Transcripts");
    });

    it("lets go of a click at once on a wheel, before its scroll settles", () => {
      const root = mount();
      place(root);
      [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")][3]!.click();
      tops.set("settings-account", -900);
      tops.set("settings-languages", 40);
      tops.set("settings-sound", 900);
      tops.set("settings-phones", 1600);
      tops.set("settings-remote", 2200);
      tops.set("settings-transcripts", 2800);
      window.dispatchEvent(new Event("scroll"));
      expect(current(root)).toBe("Phones & QR code");
      window.dispatchEvent(new Event("wheel"));
      expect(current(root)).toBe("Languages");
    });

    it("leaves no timer or frame behind when unmounted mid-settle", () => {
      vi.useFakeTimers();
      try {
        const root = mount();
        place(root);
        const before = vi.getTimerCount();
        [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")][3]!.click();
        window.dispatchEvent(new Event("scroll"));
        expect(vi.getTimerCount()).toBeGreaterThan(before);
        mounted.pop()!.unmount();
        expect(vi.getTimerCount()).toBe(before);
        expect(() => vi.runAllTimers()).not.toThrow();
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets go of a click once its scroll settles, with no wheel or key", async () => {
      const root = mount();
      place(root);
      [...root.querySelectorAll<HTMLAnchorElement>(".settings-index a")][3]!.click();
      // Something else moves the page (a scrollbar drag, Tab, the walkthrough).
      atBottom = false;
      tops.set("settings-account", -900);
      tops.set("settings-languages", 40);
      tops.set("settings-sound", 900);
      tops.set("settings-phones", 1600);
      tops.set("settings-remote", 2200);
      tops.set("settings-transcripts", 2800);
      window.dispatchEvent(new Event("scroll"));
      await settle();
      expect(current(root)).toBe("Languages");
    });
  });

  it("offers sharing only where it can be answered, needs saving on, and hands on the press", () => {
    const set = vi.spyOn(AppStore.prototype, "setTranscriptSharing").mockResolvedValue();
    try {
      const root = mount();
      const store = (mounted.at(-1) as unknown as { store: AppStore }).store;
      const screen = mounted.at(-1)!;
      const [save, share] = [...root.querySelectorAll<HTMLInputElement>("#settings-transcripts input[type=checkbox]")];
      const block = share!.closest<HTMLElement>(".switch-block")!;
      expect(block.style.display).toBe("none");
      store.sharingConsent = null;
      screen.update();
      expect(block.style.display).toBe("");
      expect([share!.checked, share!.disabled]).toEqual([false, true]);
      save!.click();
      screen.update();
      expect(share!.disabled).toBe(false);
      share!.click();
      expect(set).toHaveBeenLastCalledWith(true);
      store.sharingConsent = "yes";
      store.setSaveTranscripts(false);
      screen.update();
      expect([share!.checked, share!.disabled]).toEqual([true, false]);
      share!.click();
      expect(set).toHaveBeenLastCalledWith(false);
    } finally {
      set.mockRestore();
    }
  });

  it("lists saved transcripts, and deletes one only on a second press", async () => {
    const session = { id: "t1", churchId: null, startedAtMs: Date.now(), endedAtMs: Date.now(), languages: ["en", "ko"] };
    let held = [session];
    const saved = vi.spyOn(AppStore.prototype, "savedTranscripts").mockImplementation(async () => held);
    const remove = vi.spyOn(AppStore.prototype, "deleteTranscript").mockImplementation(async () => {
      held = [];
    });
    try {
      const root = mount();
      const section = root.querySelector("#settings-transcripts")!;
      expect(section.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(false);
      await vi.waitFor(() => expect(section.querySelector(".transcript-row")).not.toBeNull());
      expect(section.querySelector(".transcript-row")!.textContent).toContain("English, Korean");
      const button = [...section.querySelectorAll("button")].find((b) => b.textContent === "Delete")!;
      button.click();
      expect(remove).not.toHaveBeenCalled();
      expect(button.textContent).toBe("Delete for good?");
      button.click(); // the second half of a double-click
      expect(remove).not.toHaveBeenCalled();
      const later = Date.now() + 1_000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      button.click();
      vi.mocked(Date.now).mockRestore();
      expect(remove).toHaveBeenCalledWith(session);
      await vi.waitFor(() => expect(section.textContent).toContain("None yet."));
    } finally {
      saved.mockRestore();
      remove.mockRestore();
    }
  });

  it("puts the phones' language switch with the phones that spend it", () => {
    const root = mount();
    const phones = root.querySelector("#settings-phones")!;
    expect(phones.textContent).toContain("Let phones choose any language");
    expect(root.querySelector("#settings-languages")!.textContent).not.toContain(
      "Let phones choose any language",
    );
  });

  // A list since 2026-12-11: only the feeds that exist are drawn.
  it("draws one tile per listed language, and adds and removes them", () => {
    const root = mount();
    const store = (mounted.at(-1) as unknown as { store: AppStore }).store;
    const tiles = () => [...root.querySelectorAll("#settings-languages .feed.tile")];
    expect(tiles()).toHaveLength(1);
    const add = [...root.querySelectorAll<HTMLButtonElement>("#settings-languages button")].find((b) =>
      b.textContent?.includes("Add another language"),
    )!;
    add.click();
    mounted.at(-1)!.update();
    expect(tiles()).toHaveLength(2);
    expect(store.settings.feeds).toHaveLength(2);
    // Another feed's language is not offered again.
    const second = tiles()[1]!.querySelector("select")!;
    const english = [...second.options].find((o) => o.value === "en")!;
    expect(english.disabled).toBe(true);
    tiles()[0]!.querySelector<HTMLButtonElement>(".feed-remove")!.click();
    mounted.at(-1)!.update();
    expect(tiles()).toHaveLength(1);
    expect(store.settings.feeds[0]!.targetLanguage).not.toBe("en");
  });

  it("says what each language costs and how many this computer should run", () => {
    const root = mount();
    const text = root.querySelector("#settings-languages")!.textContent ?? "";
    expect(text).toContain("Each language is its own live translation session");
    expect(text).toMatch(/This computer should run about \d+ language/);
  });

  it("keeps the relay, billing and key-location facts outside the More disclosures", () => {
    const root = mount();
    const clone = root.cloneNode(true) as HTMLElement;
    for (const d of clone.querySelectorAll("details")) d.remove();
    const shown = clone.textContent ?? "";
    expect(shown).toContain("off-site, via Cloudflare");
    expect(shown).toContain("bills to your organization's Google account");
    expect(shown).toContain("The key stays in this browser; at most an encrypted backup leaves.");
    // The cost of letting phones choose is said beside the switch, before it
    // is turned on (it is off on a new console).
    expect(shown).toContain("start a new billed session");
  });
});
