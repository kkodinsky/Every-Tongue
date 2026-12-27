// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Settings } from "../lib/settings";
import { hasStringsFor } from "../lib/listenerStrings";
import { ON_DEMAND_GRACE_MS } from "../lib/onDemand";
import type { ChannelHandle } from "./store";
import { AppStore } from "./store";
import { fakeStorage, offlineSignal, silentRouter, stopStoresAfterEach } from "./testing/fakes";
import { LOG_TAIL } from "../lib/remoteProtocol";
import { SignalClient } from "../lib/signaling";
import { encodeOutputSpec, formatOutputSpec, type OutputSpec } from "../lib/outputChannels";
import { TEST_TONE_SECONDS } from "../lib/testTone";
import { SharingServer } from "./testing/sharingServer";
import { MemoryTranscripts } from "./testing/memoryTranscripts";
import { Account } from "../lib/account";
import { storedEvents, type HeldEvent } from "../lib/eventOutbox";

// No session or control room outlives the test that opened it.
stopStoresAfterEach();

// A hand-drivable channel: the store only reads these fields and calls these
// methods, so this stands in for TranslationChannel without a peer connection.
class FakeChannel implements ChannelHandle {
  state: ChannelHandle["state"] = { kind: "connecting" };
  captions = { lines: [] as { id: number; text: string; isFinal: boolean }[] };
  lastError: string | null = null;
  targetLanguage = "en";
  onChange: (() => void) | null = null;
  started = false;
  stopped = false;
  /// Undefined until set, exactly like an engine that reports no utterances —
  /// which is what the OUTPUT readout, on both surfaces, has to keep
  /// rendering honestly rather than as a zero.
  utterancesSpoken?: number;
  lastUtteranceAtMs?: number | null;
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
  /// What the store asked of this feed, so a test can check that a feed the
  /// operator never configured still follows the operator's controls.
  readonly volumes: number[] = [];
  holds = 0;
  /// Moves between live and holding, as the real channel does — and, like it,
  /// only from `live`: a feed three seconds into its handshake is not there
  /// yet. A fake that merely counted the calls would let a test pass an
  /// idempotent hold that in fact toggled twice.
  toggleHold() {
    this.holds += 1;
    if (this.state.kind === "live") this.state = { kind: "holding" };
    else if (this.state.kind === "holding") this.state = { kind: "live" };
  }
  setVolume(volume: number) {
    this.volumes.push(volume);
  }
  restarts = 0;
  /// What the channel answers; false is "declined".
  restartAnswer: boolean | void = undefined;
  restart() {
    this.restarts += 1;
    return this.restartAnswer;
  }
  /// Undefined, like an engine that leaves the judgement to its state.
  canRestart?: boolean;
  paidUntilMs?: number | null;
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
      signal: offlineSignal(),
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

  it("uses background speech for both the meter and the gate warning", () => {
    store.goLive();
    store.settings.inputFloorDb = -45;
    store.noteInputLevel(-60);
    expect(store.inputSilenceRisk).not.toBeNull();
    store.inputStream = {} as MediaStream;
    const probe = vi.spyOn(store["inputProbe"], "read").mockReturnValue(-20);
    store.sampleActivity();
    expect(store.inputLevelDbfs).toBe(-20);
    expect(store.remoteSnapshot().input).toMatchObject({ peakDbfs: -20, silenceRisk: null });
    probe.mockRestore();
    store.stopLive();
  });

  it("expires the remote reading even if the desk keeps sending snapshots", () => {
    store.inputStream = {} as MediaStream;
    store.noteInputLevel(-31);
    expect(store.inputLevelDbfs).toBe(-31);
    ticks += 2000;
    expect(store.inputLevelDbfs).toBeNull();
    store.noteInputLevel(-37);
    store.stopPreview();
    expect(store.inputLevelDbfs).toBeNull();
  });

  it("notifies subscribers on state changes", () => {
    const seen = vi.fn();
    store.subscribe(seen);
    store.goLive();
    expect(channel.started).toBe(true);
    expect(seen).toHaveBeenCalled();
  });

  describe("transcripts", () => {
    const rig = () => {
      const storage = fakeStorage();
      const settings = new Settings(storage);
      settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
      const db = new MemoryTranscripts();
      const account = new Account({ storage, client: null });
      const shop = new AppStore({
        settings, account, transcriptDb: db, signal: offlineSignal(), audioElement: document.createElement("audio"),
        createRouter: silentRouter,
      });
      const signIn = (id: string) => {
        account.state = { kind: "signed-in", church: { id, name: id }, email: "a@b.c" };
        account.onChange?.();
      };
      return { shop, db, settings, signIn };
    };
    // What the engine sends, through the real channel the store built.
    const say = (channel: unknown, heard: string, said: string) => {
      const inner = channel as { _state: unknown; onSocketMessage(data: string): void };
      inner._state = { kind: "live" };
      inner.onSocketMessage(
        JSON.stringify({ serverContent: { inputTranscription: { text: heard }, outputTranscription: { text: said } } }),
      );
    };

    it("keeps the words of a desk feed and of one a phone asked for, under the organization that went live", async () => {
      const { shop, db, signIn } = rig();
      signIn("a");
      shop.setSaveTranscripts(true);
      shop.goLive();
      say(shop.channels[0], "Tere.", "Hello.");
      const asked = (shop as unknown as { buildOnDemandChannel(l: string, f: () => void): unknown }).buildOnDemandChannel("ko", () => {});
      say(asked, "Tere.", "안녕하세요.");
      shop.stopLive();
      const [session] = await shop.savedTranscripts();
      expect(session).toMatchObject({ churchId: "a", languages: ["en", "ko"] });
      expect(session?.endedAtMs).not.toBeNull();
      expect([...db.kept.values()].map((l) => [l.language, l.role, l.text])).toEqual([
        ["en", "heard", "Tere."], ["en", "said", "Hello."], ["ko", "heard", "Tere."], ["ko", "said", "안녕하세요."],
      ]);
      signIn("b");
      expect(await shop.savedTranscripts()).toEqual([]);
    });

    it("keeps nothing for an organization that did not choose it, on a laptop where another did", async () => {
      const { shop, db, signIn } = rig();
      signIn("a");
      shop.setSaveTranscripts(true);
      signIn("b");
      expect(shop.savesTranscripts).toBe(false);
      shop.goLive();
      say(shop.channels[0], "Tere.", "Hello.");
      shop.stopLive();
      await shop.transcripts.settled();
      expect(db.kept.size).toBe(0);
    });

    it("stops the moment it is switched off, here or in another window", async () => {
      const { shop, db, settings } = rig();
      shop.setSaveTranscripts(true);
      expect(shop.transcripts.recordingId).toBeNull(); // from the next Go Live
      shop.goLive();
      shop.setSaveTranscripts(false);
      expect(shop.transcripts.recordingId).toBeNull();
      shop.stopLive();
      shop.setSaveTranscripts(true);
      shop.goLive();
      settings.setSavesTranscripts(null, false); // the other window
      say(shop.channels[0], "Tere.", "Hello.");
      expect(shop.transcripts.recordingId).toBeNull();
      shop.stopLive();
      await shop.transcripts.settled();
      expect(db.kept.size).toBe(0);
    });
  });

  describe("sharing transcripts", () => {
    const rig = async (consent: string | null = "consent-0") => {
      const storage = fakeStorage();
      const settings = new Settings(storage);
      settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
      const server = new SharingServer();
      server.consent = consent;
      const db = new MemoryTranscripts();
      const open = () => {
        const account = new Account({ storage, client: server.client });
        const shop = new AppStore({
          settings, account, transcriptDb: db, signal: offlineSignal(), audioElement: document.createElement("audio"),
          createRouter: silentRouter, createChannel: () => new FakeChannel(),
        });
        const signIn = (id: string) => {
          account.state = { kind: "signed-in", church: { id, name: id }, email: "a@b.c" };
          account.onChange?.();
        };
        return { shop, signIn };
      };
      const { shop, signIn } = open();
      signIn("a");
      await vi.waitFor(() => expect(shop.sharingConsent).not.toBeUndefined());
      shop.setSaveTranscripts(true);
      const hold = async (words = "Hello.") => {
        shop.goLive();
        shop.transcripts.note("en", "said", words, "models/m");
        await shop.transcripts.settled();
        const id = shop.transcripts.recordingId!;
        shop.stopLive();
        await shop.transcripts.settled();
        return id;
      };
      const row = async (id: string) => (await shop.savedTranscripts()).find((s) => s.id === id)!;
      return { shop, signIn, server, db, settings, open, hold, row };
    };

    it("sends a session after End Session, and nothing while one is live", async () => {
      const { shop, server } = await rig();
      shop.goLive();
      expect(shop.transcripts.sharing).toBe(true);
      shop.transcripts.note("en", "said", "Hel\u0000lo\ud800.", "models/m");
      await shop.shareSaved();
      expect(server.calls).not.toContain("share_transcript_lines");
      shop.stopLive();
      await vi.waitFor(() => expect(server.lines.size).toBe(1));
      expect([...server.lines.values()][0]).toMatchObject({
        language: "en", role: "said", model: "models/m", text: "Hello\ufffd.", seq: 0,
      });
      await vi.waitFor(async () => expect((await shop.savedTranscripts())[0]?.sharedAtMs).toBeDefined());
    });

    it("shares nothing recorded while the answer was unknown, was no, or was another organization's", async () => {
      const { shop, server, hold, signIn } = await rig(null);
      await hold();
      await shop.setTranscriptSharing(true);
      await shop.shareSaved();
      expect(server.lines.size).toBe(0); // it was said before the yes
      signIn("b");
      expect(shop.sharingConsent).toBeUndefined();
      shop.setSaveTranscripts(true);
      shop.goLive();
      expect(shop.transcripts.sharing).toBe(false);
      shop.stopLive();
    });

    it("off counts from the press, is owed until the server confirms it, and survives a reload", async () => {
      const { shop, server, hold, settings, open } = await rig();
      server.down.set("share_transcript_lines", "lost");
      await hold("Unsent.");
      server.down.clear();
      server.down.set("set_transcript_sharing", "lost").set("transcript_sharing", "lost");
      shop.goLive();
      const done = shop.setTranscriptSharing(false);
      expect(shop.transcripts.sharing).toBe(false);
      await done;
      shop.stopLive();
      await shop.shareSaved();
      expect(server.lines.size).toBe(0);
      expect(shop.sharingOffPending).toBe(true);
      expect(server.consent).toBe("consent-0"); // it never heard
      server.down.clear();
      const again = open();
      again.signIn("a");
      await vi.waitFor(() => expect(settings.sharingOffPending("a")).toBe(false));
      expect(server.consent).toBeNull();
      expect(again.shop.sharingConsent).toBeNull();
    });

    it("pressing on again does not cancel an off the server never heard", async () => {
      const { shop, server, hold } = await rig();
      await hold();
      await vi.waitFor(() => expect(server.lines.size).toBe(1));
      server.down.set("set_transcript_sharing", "lost").set("transcript_sharing", "lost");
      await shop.setTranscriptSharing(false);
      await shop.setTranscriptSharing(true); // still offline
      expect(shop.sharingOffPending).toBe(true);
      expect(shop.sharingConsent).toBeNull();
      expect(shop.sharingBusy).toBe(false);
      server.down.clear();
      await shop.setTranscriptSharing(true);
      expect(server.lines.size).toBe(0);
      expect(shop.sharingOffPending).toBe(false);
      expect(shop.sharingConsent).toBe("consent-1"); // a new yes, not the old one
    });

    it("off works in a browser with no room to write it down", async () => {
      const { shop, server, settings } = await rig();
      const full = vi.spyOn((settings as unknown as { storage: Storage }).storage, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      server.down.set("set_transcript_sharing", "lost").set("transcript_sharing", "lost");
      await shop.setTranscriptSharing(false);
      expect(shop.sharingOffPending).toBe(true);
      server.down.clear();
      await shop.refreshSharing();
      full.mockRestore();
      expect(server.consent).toBeNull();
      expect(shop.sharingOffPending).toBe(false);
    });

    it("an off pressed in another window stops this one sending or recording under the old yes", async () => {
      const { shop, server, hold, settings } = await rig();
      server.down.set("share_transcript_lines", "lost");
      await hold();
      await shop.shareSaved();
      server.down.clear();
      settings.setSharingOffPending("a", true);
      await shop.shareSaved();
      expect(server.lines.size).toBe(0);
      shop.goLive();
      expect(shop.transcripts.sharing).toBe(false);
      shop.stopLive();
    });

    it("deletes the shared copy even where this window thinks the consent is over", async () => {
      const { shop, server, hold, row } = await rig();
      const id = await hold();
      await vi.waitFor(() => expect(server.lines.size).toBe(1));
      shop.sharingConsent = null; // consent ended, its lines kept, or another window's change unseen
      await shop.deleteTranscript(await row(id));
      expect(server.lines.size).toBe(0);
    });

    it("believes the server, not the lost reply, about a switch that did go through", async () => {
      const { shop, server } = await rig(null);
      server.down.set("set_transcript_sharing", "acts");
      await shop.setTranscriptSharing(true);
      expect(shop.sharingConsent).toBe("consent-1");
      expect(shop.sharingFailed).toBe(false);
    });

    it("does not let a slow read put back a switch turned off since", async () => {
      const { shop, server } = await rig();
      let answer = () => {};
      server.hold.set("transcript_sharing", new Promise((r) => (answer = r)));
      const slow = shop.refreshSharing();
      await shop.setTranscriptSharing(false);
      answer();
      await slow;
      expect(shop.sharingConsent).toBeNull();
    });

    it("leaves an older unsent session alone while a service is live", async () => {
      const { shop, server, hold } = await rig();
      server.down.set("share_transcript_lines", "lost");
      await hold();
      await shop.shareSaved();
      server.down.clear();
      shop.goLive();
      await shop.shareSaved();
      expect(server.lines.size).toBe(0);
      shop.stopLive();
      await vi.waitFor(() => expect(server.lines.size).toBe(1));
    });

    it("takes the new answer when a send finds another laptop has changed it", async () => {
      const { shop, server, hold } = await rig();
      server.down.set("share_transcript_lines", "lost");
      await hold();
      await shop.shareSaved();
      server.down.clear();
      server.consent = "consent-from-elsewhere";
      expect(shop.sharingConsent).toBe("consent-0");
      await shop.shareSaved();
      expect(shop.sharingConsent).toBe("consent-from-elsewhere");
      expect(server.lines.size).toBe(0);
    });

    it("deletes the shared copy with the transcript, even one whose send is under way", async () => {
      const { shop, server, db, hold, row } = await rig();
      server.down.set("share_transcript_lines", "lost");
      const id = await hold();
      await shop.shareSaved();
      server.down.clear();
      let answer = () => {};
      server.hold.set("share_transcript_lines", new Promise((r) => (answer = r)));
      const session = await row(id);
      const sending = shop.shareSaved();
      const deleting = shop.deleteTranscript(session);
      const after = shop.shareSaved();
      answer();
      await Promise.all([sending, deleting, after]);
      expect(server.deleted.has(id)).toBe(true);
      expect(server.lines.size).toBe(0);
      expect(db.held.has(id)).toBe(false);
    });

    it("keeps a transcript whose shared copy could not be deleted", async () => {
      const { shop, server, db, hold, row } = await rig();
      const id = await hold();
      server.down.set("delete_shared_session", "lost");
      await expect(shop.deleteTranscript(await row(id))).rejects.toThrow("shared copy");
      expect(db.held.has(id)).toBe(true);
    });
  });

  it("logs connection state transitions to the error log", () => {
    store.goLive();
    channel.drive({ state: { kind: "connecting" } });
    channel.drive({ state: { kind: "live" } });
    const messages = store.errorLog.entries.map((e) => e.message);
    // Named by feed: with two languages on air, "reconnecting" alone explains
    // nothing to whoever reads the log after the service.
    expect(messages).toContain("English: connecting");
    expect(messages).toContain("English: live");
  });

  it("logs a server error once, not on every unrelated change", () => {
    store.goLive();
    channel.drive({ lastError: "session expired" });
    channel.drive({ state: { kind: "live" } }); // unrelated change, same error
    const errors = store.errorLog.entries.filter((e) => e.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("English: session expired");
  });

  it("refuses the test tone while live, and says so", async () => {
    store.goLive();
    await store.testAudioOutput();
    expect(store.audioTestResult).toContain("not while live");
  });

  /// A phone asking for the healthy language must not wait behind the broken
  /// one. A feed that has failed or is between sockets has no stream to offer
  /// and is not asked; a live one whose tap stalls is given a few seconds, not
  /// the phone's whole answer window.
  it("does not let one feed that never answers hold up the others' streams", async () => {
    vi.useFakeTimers();
    try {
      const stuck = new FakeChannel();
      stuck.targetLanguage = "ru";
      stuck.state = { kind: "live" };
      stuck.listenerStream = () => new Promise(() => {});
      const dead = new FakeChannel();
      dead.targetLanguage = "et";
      dead.state = { kind: "reconnecting", attempt: 2 };
      dead.listenerStream = () => new Promise(() => {});
      channel.feed = { id: "en-tap" } as unknown as MediaStream;
      channel.state = { kind: "live" };
      store.goLive();
      store.channels.push(stuck, dead);

      const feeds = store.listenerFeeds();
      await vi.advanceTimersByTimeAsync(4_500);
      expect(await feeds).toEqual([{ language: "en", stream: { id: "en-tap" } }]);
    } finally {
      vi.useRealTimers();
    }
  });

  /// A tap that throws is a fault worth a line — not a silent "no feed".
  it("logs a listener tap that throws instead of swallowing it", async () => {
    channel.state = { kind: "live" };
    channel.listenerStream = async () => {
      throw new Error("graph closed");
    };
    store.goLive();
    expect(await store.listenerFeeds()).toEqual([]);
    expect(store.errorLog.entries.map((e) => e.message)).toContain(
      "English: listener tap failed: Error: graph closed",
    );
  });

  /// A synced slot from a newer build may name a language this build cannot
  /// speak. It is skipped and named, never started and never rewritten.
  it("skips a slot whose language this build does not speak, and says so", () => {
    store.settings.feeds = [
      { targetLanguage: "en", output: "device" },
      { targetLanguage: "xx", output: "device" },
    ];
    store.goLive();
    expect(store.channels.map((c) => c.targetLanguage)).toEqual(["en"]);
    expect(store.errorLog.entries.map((e) => e.message)).toContainEqual(
      expect.stringContaining('feed skipped: "xx"'),
    );
    // The setting itself is untouched: it belongs to the church, not this build.
    expect(store.settings.feeds[1]?.targetLanguage).toBe("xx");
  });
  it("says why when there are no languages to start", () => {
    store.settings.feeds = [];
    store.goLive();
    expect(store.channels).toHaveLength(0);
    expect(store.errorLog.entries.map((e) => e.message)).toContainEqual(
      expect.stringContaining("no languages are listed"),
    );
  });

  // The tile used to take its route from Settings' list by position, so a
  // skipped language gave every feed after it its neighbour's output.
  it("names each running feed's own output when an earlier one was skipped", () => {
    store.settings.feeds = [
      { targetLanguage: "xx", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
    ];
    store.goLive();
    expect(store.feedFacts()[0]).toMatchObject({ language: "ru", route: "ch 2 mono" });
  });

  it("snapshots room languages at goLive and resets them on stopLive", () => {
    expect(store.activeRoomLanguages).toEqual([]);
    store.settings.roomLanguages = ["et", "ru"];
    expect(store.activeRoomLanguages).toEqual(["et", "ru"]);
    store.goLive();
    store.settings.roomLanguages = ["en"];
    expect(store.activeRoomLanguages).toEqual(["et", "ru"]);
    store.stopLive();
    expect(store.activeRoomLanguages).toEqual(["en"]);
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

// Feeds a congregant asked for. Everything here is money the church spends
// without the operator having decided to, so the tests are about two things:
// that a language nobody configured can still be heard, and that nothing keeps
// running once nobody is listening to it.
describe("on-demand feeds", () => {
  let store: AppStore;
  let extras: FakeChannel[];
  let clock: number;

  const build = (limit?: number) => {
    clock = 0;
    extras = [];
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    // The ceiling is what the computer can carry less the desk's one language.
    const budget = 1 + (limit ?? 2);
    settings.phonesChooseLanguages = true;
    const slot = new FakeChannel();
    slot.feed = { id: "slot" } as unknown as MediaStream;
    store = new AppStore({
      signal: offlineSignal(),
      settings,
      audioElement: document.createElement("audio"),
      now: () => clock,
      sessionBudget: () => budget,
      createChannel: (s, onChange) => {
        slot.targetLanguage = s.targetLanguage;
        slot.onChange = onChange;
        return slot;
      },
      createOnDemandChannel: (language, onChange) => {
        const channel = new FakeChannel();
        channel.targetLanguage = language;
        channel.feed = { id: language } as unknown as MediaStream;
        channel.onChange = onChange;
        extras.push(channel);
        return channel;
      },
    });
    store.goLive();
    // Go Live opens the phone room (always on since 2026-12-11), and its poll
    // sweeps on a real timer. These tests drive the sweep by hand.
    store.stopListeners();
  };

  beforeEach(() => build());

  // The Korean family's Sunday, in one assertion.
  it("starts a feed for a language nobody configured", async () => {
    expect(await store.startOnDemandFeed("ko")).toEqual({
      language: "ko",
      stream: { id: "ko" },
    });
    expect(extras.map((c) => c.targetLanguage)).toEqual(["ko"]);
    expect(extras[0]?.started).toBe(true);
  });

  // A second phone on the same language rides the feed the first one caused.
  // Two sessions in one language would be twice the bill for one sermon.
  it("never opens a second session in a language it is already speaking", async () => {
    await store.startOnDemandFeed("ko");
    await store.startOnDemandFeed("ko");
    expect(extras).toHaveLength(1);
  });

  it("refuses past the operator's ceiling, and says so in the log", async () => {
    build(1);
    expect(await store.startOnDemandFeed("ko")).not.toBeNull();
    expect(await store.startOnDemandFeed("ja")).toBeNull();
    expect(extras).toHaveLength(1);
    expect(store.errorLog.entries.map((e) => e.message).join(" ")).toContain("on-demand limit");
  });

  // The loop the 2026-11-11 review found: ask for a language, leave, wait out
  // the grace period, ask again — on included time a ten-minute slice per lap,
  // because the feed was stopped with most of its paid slice unused.
  /// An on-request feed on included time: live, and holding a slice that
  /// runs out ten minutes after it started.
  const paidFeed = async () => {
    await store.startOnDemandFeed("ko");
    const feed = extras[0] as FakeChannel & { paidUntilMs: number | null };
    feed.state = { kind: "live" };
    feed.paidUntilMs = 10 * 60_000;
    return feed;
  };

  it("lets an empty feed run out the included time it already paid for", async () => {
    const feed = await paidFeed();

    clock = 91_000; // past the grace period with nobody on it
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(false);

    // The phone that asks again lands on the running feed: nothing new starts.
    await store.startOnDemandFeed("ko");
    expect(extras).toHaveLength(1);

    clock = 10 * 60_000 - 90_000; // before the reconnect that would buy another
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(true);
  });

  // THE ONE THAT MATTERS. Every reconnect buys a slice, and during an outage
  // a feed keeps reconnecting. If each purchase pushed the hold out, a feed
  // nobody is on would buy its way through the outage a slice at a time.
  it("does not let a slice bought while empty keep the feed alive", async () => {
    const feed = await paidFeed();
    clock = 91_000;
    store.sweepOnDemandFeeds();

    feed.paidUntilMs = 30 * 60_000; // a reconnect bought another, later, slice
    clock = 10 * 60_000 - 90_000;
    store.sweepOnDemandFeeds();

    expect(feed.stopped).toBe(true);
  });

  it("stops an empty feed that has dropped, rather than let it reconnect for nobody", async () => {
    const feed = await paidFeed();
    feed.state = { kind: "reconnecting", attempt: 1 } as ChannelHandle["state"];

    clock = 91_000;
    store.sweepOnDemandFeeds();

    expect(feed.stopped).toBe(true);
  });

  /// What the sweep sees as "the phones currently on a language".
  const listeningTo = (...languages: string[]) => {
    (store as unknown as { broadcast: unknown }).broadcast = {
      listeners: languages.map((language) => ({ language })),
      room: "ABCDEF",
      stop() {},
    };
  };

  it("starts the hold afresh once somebody has been on the feed", async () => {
    const feed = await paidFeed();
    clock = 91_000;
    store.sweepOnDemandFeeds(); // held to the first slice, ending at 10:00

    // A listener joins; the feed reconnects onto a new slice; they leave.
    listeningTo("ko");
    clock = 9 * 60_000;
    store.sweepOnDemandFeeds();
    feed.paidUntilMs = 20 * 60_000;
    listeningTo();
    clock = 12 * 60_000;
    store.sweepOnDemandFeeds();
    clock = 14 * 60_000;
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(false); // running out the slice it emptied on

    clock = 20 * 60_000 - 90_000;
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(true);
  });

  /// A feed caught mid-reconnect when its listener leaves is holding the slice
  /// that has just run out. The hold is taken once it is translating again.
  it("takes the hold from a feed that is translating, not one mid-reconnect", async () => {
    const feed = await paidFeed();
    listeningTo("ko");
    store.sweepOnDemandFeeds();
    listeningTo();
    feed.state = { kind: "reconnecting", attempt: 1 } as ChannelHandle["state"];
    clock = 10 * 60_000;
    store.sweepOnDemandFeeds(); // empties here, on the expired first slice

    feed.state = { kind: "live" };
    feed.paidUntilMs = 20 * 60_000; // the reconnect's slice
    clock = 10 * 60_000 + 91_000;
    store.sweepOnDemandFeeds();

    expect(feed.stopped).toBe(false);
  });

  it("stops holding a feed that has moved to the organization's own key", async () => {
    const feed = await paidFeed();
    clock = 91_000;
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(false);

    feed.paidUntilMs = null; // reconnected on a key the operator just added
    clock = 92_000;
    store.sweepOnDemandFeeds();

    expect(feed.stopped).toBe(true);
  });

  /// An empty feed that drops must not reconnect: that buys a slice for nobody.
  it("tells a feed when nobody is on it, and when somebody is again", async () => {
    const feed = (await paidFeed()) as FakeChannel & { unattended?: boolean };
    (feed as unknown as ChannelHandle).setUnattended = (u) => void (feed.unattended = u);

    clock = 30_000; // inside the grace period: the listener may be on their way back
    store.sweepOnDemandFeeds();
    expect(feed.unattended).toBe(false);

    clock = 91_000;
    store.sweepOnDemandFeeds();
    expect(feed.unattended).toBe(true);

    listeningTo("ko");
    store.sweepOnDemandFeeds();
    expect(feed.unattended).toBe(false);
  });

  // A held feed that dropped with nobody on it has stopped itself. Left
  // registered, it was offered as running and refused everyone who asked.
  it("starts a stopped feed afresh for the phone that asks for it", async () => {
    const feed = await paidFeed();
    feed.state = { kind: "idle" }; // it stopped itself; the sweep has not run yet

    expect(await store.startOnDemandFeed("ko")).not.toBeNull();

    expect(extras).toHaveLength(2);
    expect(extras[1]?.started).toBe(true);
  });

  it("clears a stopped feed even while a phone is still connected to it", async () => {
    const feed = await paidFeed();
    listeningTo("ko"); // a peer holding the ended track
    feed.state = { kind: "idle" };

    store.sweepOnDemandFeeds();

    expect(store.onDemand.has("ko")).toBe(false);
  });

  // The sweep only runs once a second. In between, a listener who rejoins a
  // held feed must already be safe from a drop ending it under them.
  it("marks a feed attended the moment somebody rejoins it", async () => {
    const feed = (await paidFeed()) as FakeChannel & { unattended?: boolean };
    (feed as unknown as ChannelHandle).setUnattended = (u) => void (feed.unattended = u);
    clock = 91_000;
    store.sweepOnDemandFeeds();
    expect(feed.unattended).toBe(true);

    await store.startOnDemandFeed("ko"); // no sweep in between

    expect(feed.unattended).toBe(false);
  });

  it("never evicts a feed a phone is on or joining, whatever the last sweep saw", async () => {
    build(1);
    const feed = await paidFeed();
    clock = 91_000;
    store.sweepOnDemandFeeds(); // empty past grace: evictable
    listeningTo("ko"); // …and then somebody rejoins, before the next sweep

    expect(store.onDemandHeadroom).toBe(0);
    expect(await store.startOnDemandFeed("ja")).toBeNull();
    expect(feed.stopped).toBe(false);
  });

  // The visiting family: both places under the ceiling are held by feeds
  // nobody is on, and Korean used to be refused for minutes.
  it("lets an empty held feed give way to a language somebody is asking for", async () => {
    build(1);
    const feed = await paidFeed();
    clock = 91_000;
    store.sweepOnDemandFeeds();
    expect(feed.stopped).toBe(false);
    expect(store.onDemandHeadroom).toBe(1); // so the phones' menu still offers it

    expect(await store.startOnDemandFeed("ja")).not.toBeNull();

    expect(feed.stopped).toBe(true);
    expect(extras.map((c) => c.targetLanguage)).toEqual(["ko", "ja"]);
  });

  // Two families through the door together must both be served; a door code
  // rotating languages must not get a slice per ask.
  it("makes room for a burst, then stops until the window moves on", async () => {
    build(1);
    await paidFeed();
    const languages = ["ja", "es", "de", "fr"];
    const outcomes: boolean[] = [];
    for (const language of languages) {
      clock += 91_000; // the feed before it is empty past its grace period
      store.sweepOnDemandFeeds();
      const started = (await store.startOnDemandFeed(language)) !== null;
      outcomes.push(started);
      if (started) {
        const feed = extras[extras.length - 1] as FakeChannel & { paidUntilMs: number | null };
        feed.state = { kind: "live" };
        feed.paidUntilMs = clock + 10 * 60_000;
      }
    }
    // Three give way inside the quarter hour; the fourth ask is refused.
    expect(outcomes).toEqual([true, true, true, false]);
    expect(store.onDemandHeadroom).toBe(0);

    // Keep the feed in the way held well past the window, so what lets the
    // next language in is the window moving on and not its slice running out.
    const held = extras[extras.length - 1] as FakeChannel & { paidUntilMs: number | null };
    (store.onDemand.get(held.targetLanguage) as { heldUntilMs?: number | null }).heldUntilMs =
      clock + 60 * 60_000;
    held.paidUntilMs = clock + 60 * 60_000;

    // The first eviction was three 91 s laps ago; stop a second short of it
    // ageing out of the fifteen-minute window.
    clock += 15 * 60_000 - 91_000 * 3 - 1000;
    store.sweepOnDemandFeeds();
    expect(await store.startOnDemandFeed("fr")).toBeNull();

    clock += 1000;
    store.sweepOnDemandFeeds();
    expect(await store.startOnDemandFeed("fr")).not.toBeNull();
    expect(held.stopped).toBe(true); // it gave way: an eviction, not an expiry
  });

  // A ceiling of zero is a church that has decided phones get exactly the
  // languages the desk configured. It has to be a real refusal, and the menu
  // has to stop offering what would be refused.
  it("starts nothing at all at a ceiling of zero", async () => {
    build(0);
    expect(await store.startOnDemandFeed("ko")).toBeNull();
    expect(extras).toHaveLength(0);
    expect(store.listenerLanguages()).toEqual([{ code: "en", name: "English" }]);
  });

  it("refuses a language this build cannot speak or explain itself in", async () => {
    expect(await store.startOnDemandFeed("qq")).toBeNull();
    expect(extras).toHaveLength(0);
  });

  // Reaching the start path with a configured slot's own language means that
  // slot has no stream — it failed, or is reconnecting. A second session in the
  // same language would pay twice for one sermon and hide the broken feed
  // behind a working phone one.
  it("never shadows a configured slot, even when that slot has no audio", async () => {
    expect(await store.startOnDemandFeed("en")).toBeNull();
    expect(extras).toHaveLength(0);
  });

  it("starts nothing while the console is idle", async () => {
    store.stopLive();
    expect(await store.startOnDemandFeed("ko")).toBeNull();
  });

  it("offers the running feeds plainly and the rest as startable", () => {
    const menu = store.listenerLanguages();
    expect(menu[0]).toEqual({ code: "en", name: "English" });
    expect(menu.find((f) => f.code === "ko")).toEqual({
      code: "ko",
      name: "Korean",
      onDemand: true,
    });
    // Never a language the page could not then talk to the listener in.
    expect(menu.every((f) => hasStringsFor(f.code))).toBe(true);
  });

  it("stops flagging a language once its feed is up", async () => {
    await store.startOnDemandFeed("ko");
    expect(store.listenerLanguages().find((f) => f.code === "ko")).toEqual({
      code: "ko",
      name: "Korean",
    });
  });

  it("offers no extras once the ceiling is full", async () => {
    build(1);
    await store.startOnDemandFeed("ko");
    expect(store.listenerLanguages()).toEqual([
      { code: "en", name: "English" },
      { code: "ko", name: "Korean" },
    ]);
  });

  it("serves captions for a feed a phone caused, like any other", async () => {
    await store.startOnDemandFeed("ko");
    extras[0]!.captions.lines = [{ id: 1, text: "말씀", isFinal: true }];
    expect(store.listenerCaptions("ko")).toHaveLength(1);
  });

  // The teardown rule. Not on the tick the last listener left — a phone that
  // drops and taps again arrives as a brand-new peer, and reaping instantly
  // would charge every one of those another Gemini start.
  it("keeps an empty feed through the grace period, then stops it", async () => {
    // The idle clock starts at the moment the feed is registered, not at the
    // moment its listener leaves: a feed whose phone never arrives at all —
    // the join that timed out, the congregant who gave up — must be reaped on
    // the same schedule as one that has been abandoned.
    await store.startOnDemandFeed("ko");
    clock = ON_DEMAND_GRACE_MS - 1;
    store.sweepOnDemandFeeds();
    expect(extras[0]?.stopped).toBe(false);

    clock = ON_DEMAND_GRACE_MS;
    store.sweepOnDemandFeeds();
    expect(extras[0]?.stopped).toBe(true);
    expect(store.onDemandChannels).toHaveLength(0);
    expect(store.errorLog.entries.map((e) => e.message).join(" ")).toContain("nobody listening");
  });

  it("ends every extra feed with the session", async () => {
    await store.startOnDemandFeed("ko");
    await store.startOnDemandFeed("ja");
    store.stopLive();
    expect(extras.map((c) => c.stopped)).toEqual([true, true]);
    expect(store.onDemandChannels).toHaveLength(0);
  });

  it("holds an on-demand language started during a private conversation", async () => {
    (store.channels[0] as FakeChannel).state = { kind: "holding" };
    await store.startOnDemandFeed("ko");
    expect(extras[0]?.holds).toBe(1);
  });

  it("carries the operator's volume and hold to feeds they did not configure", async () => {
    await store.startOnDemandFeed("ko");
    store.setVolume(0.4);
    store.toggleHold();
    expect(extras[0]?.volumes).toContain(0.4);
    expect(extras[0]?.holds).toBe(1);
  });
});

/// Two configured languages. The band and the log used to follow slot 0 only,
/// so the second language could die with the one surface that must land from
/// across the booth still saying ON AIR.
describe("AppStore with two feeds", () => {
  let store: AppStore;
  let feeds: FakeChannel[];

  beforeEach(() => {
    feeds = [];
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.feeds = [
      { targetLanguage: "en", output: "m0" },
      { targetLanguage: "ru", output: "m1" },
    ];
    store = new AppStore({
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
    store.goLive();
    for (const feed of feeds) feed.drive({ state: { kind: "live" } });
  });

  it("shows the worst feed on the band, not the first", () => {
    expect(store.worstState.kind).toBe("live");
    feeds[1]!.drive({ state: { kind: "reconnecting", attempt: 2 } });
    expect(store.worstState).toEqual({ kind: "reconnecting", attempt: 2 });
    feeds[1]!.drive({ state: { kind: "failed", message: "gave up" }, lastError: "gave up" });
    expect(store.worstState.kind).toBe("failed");
    expect(store.bandError).toBe("Russian: gave up");
  });

  // 2026-11-22: Korean stopped while English carried on, and the only
  // restart was End Session for both.
  it("restarts one feed and leaves the other alone", () => {
    store.restartFeed(1);
    expect(feeds.map((f) => f.restarts)).toEqual([0, 1]);
    expect(feeds.map((f) => f.stopped)).toEqual([false, false]);
    expect(store.errorLog.entries.map((e) => e.message)).toContain(
      "Russian: restarted by the operator",
    );
  });

  it("does not restart a feed that is already on its way up", () => {
    feeds[1]!.drive({ state: { kind: "reconnecting", attempt: 1 } });
    expect(store.canRestartFeed(1)).toBe(false);
    store.restartFeed(1);
    expect(feeds[1]!.restarts).toBe(0);
    // A failed feed is the one that most needs it.
    feeds[1]!.drive({ state: { kind: "failed", message: "gave up" } });
    expect(store.canRestartFeed(1)).toBe(true);
  });

  // The channel knows what its state does not say: nobody listening, or
  // connecting for too long to be a handshake.
  it("takes the channel's word on whether a restart would do anything", () => {
    feeds[1]!.canRestart = false;
    expect(store.canRestartFeed(1)).toBe(false);
    feeds[1]!.drive({ state: { kind: "connecting" } });
    feeds[1]!.canRestart = true;
    expect(store.canRestartFeed(1)).toBe(true);
  });

  it("does not log a restart the channel declined", () => {
    feeds[1]!.restartAnswer = false;
    store.restartFeed(1);
    expect(store.errorLog.entries.map((e) => e.message).join("\n")).not.toContain("restarted");
  });

  // "May": the purchase is decided inside the start that follows.
  it("says in the log that a restart on included time may cost a slice", () => {
    // Judged by the credential the restart will start on, not by what the
    // feed is running on now: a feed whose key was taken away buys a slice.
    store.settings.geminiKeys.selectedId = null;
    store.restartFeed(1);
    expect(store.errorLog.entries.map((e) => e.message)).toContain(
      "Russian: restarted by the operator — this may use a new slice of included time",
    );
  });

  it("says nothing about cost on the organization's own key", () => {
    // Even for a feed still inside a slice it bought before the key was added.
    feeds[1]!.paidUntilMs = Date.now() + 60_000;
    store.restartFeed(1);
    const messages = store.errorLog.entries.map((e) => e.message);
    expect(messages).toContain("Russian: restarted by the operator");
    expect(messages.join("\n")).not.toContain("slice");
  });

  // On-request feeds leave from the middle of the list. A press on a tile
  // drawn for one language must not restart whichever feed sits there now.
  it("does not restart a different language than the tile was drawn with", () => {
    store.restartFeed(1, "en");
    expect(feeds.map((f) => f.restarts)).toEqual([0, 0]);
    store.restartFeed(1, "ru");
    expect(feeds.map((f) => f.restarts)).toEqual([0, 1]);
  });

  it("knows a restart spends included time only when there is no key of the organization's own", () => {
    expect(store.restartSpendsIncludedTime).toBe(false);
    store.settings.geminiKeys.selectedId = null;
    expect(store.restartSpendsIncludedTime).toBe(true);
  });

  it("has nothing to restart once the session has ended", () => {
    store.stopLive();
    expect(store.canRestartFeed(0)).toBe(false);
    store.restartFeed(0);
    expect(feeds[0]!.restarts).toBe(0);
  });

  it("logs each feed's own transitions and errors", () => {
    feeds[1]!.drive({ state: { kind: "reconnecting", attempt: 1 }, lastError: "socket closed" });
    const messages = store.errorLog.entries.map((e) => e.message);
    expect(messages).toContain("Russian: reconnecting (attempt 1)");
    expect(messages).toContain("Russian: socket closed");
    // The healthy feed's log is untouched by its neighbour.
    expect(messages.filter((m) => m.startsWith("English:"))).toEqual(["English: live"]);
  });
});

describe("the test tone", () => {
  let store: AppStore;
  let beeped: string[];
  let beepedAt: number[];

  beforeEach(() => {
    vi.useFakeTimers();
    beeped = [];
    beepedAt = [];
    const settings = new Settings(fakeStorage());
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    settings.feeds = [
      { targetLanguage: "et", output: "m0" },
      { targetLanguage: "ru", output: "m2" },
    ];
    store = new AppStore({
      signal: offlineSignal(),
      settings,
      audioElement: document.createElement("audio"),
      createRouter: () => {
        const router = silentRouter();
        Object.assign(router, {
          state: "running",
          // Like the real router: its first schedules report "scheduled …".
          enqueue: (_bytes: ArrayBuffer, spec: OutputSpec) => {
            beeped.push(formatOutputSpec(encodeOutputSpec(spec)));
            beepedAt.push(Date.now());
            router.onDiagnostic?.(`scheduled ${encodeOutputSpec(spec)} +0.02s dur=2.50s running ch=8`);
          },
        });
        return router;
      },
    });
  });

  afterEach(() => vi.useRealTimers());

  const runTest = async () => {
    const done = store.testAudioOutput();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
  };

  // Report from the booth: only the first output ever got the signal.
  it("beeps every feed's output by default", async () => {
    await runTest();
    expect(beeped).toEqual(["ch 1 mono", "ch 3 mono"]);
    expect(store.audioTestResult).toContain("ch 1 mono and ch 3 mono");
    expect(store.setupSnapshot.outputTest).toBe("pass");
  });

  // The beep follows the volume fader, so at mute nothing plays — that must
  // read as the fader, not pass and blame the wiring.
  it("refuses to pass a muted fader", async () => {
    store.setVolume(0);
    await runTest();
    expect(beeped).toEqual([]);
    expect(store.audioTestResult).toMatch(/^✗.*mute/);
    expect(store.setupSnapshot.outputTest).toBe("muted");
  });

  // Every fresh router reports its first schedules. Read as faults, they
  // failed every routed test on real hardware and Setup could never pass.
  it("does not count the router's scheduling diagnostics as failures", async () => {
    await runTest();
    expect(store.audioTestResult).toMatch(/^✓/);
    expect(store.errorLog.entries.some((e) => e.message.includes("scheduled m0"))).toBe(true);
  });

  // The church's tech team: "All outputs" should play on every output
  // together, not one after another from the first.
  it("beeps every output at the same time", async () => {
    await runTest();
    expect(beepedAt[1]! - beepedAt[0]!).toBeLessThan(TEST_TONE_SECONDS * 1000);
  });

  it("credits the device that was tested, even if it changes mid-tone", async () => {
    store.devices = {
      inputs: [],
      outputs: [
        { deviceId: "dante", label: "Dante" },
        { deviceId: "speakers", label: "Speakers" },
      ],
    } as unknown as AppStore["devices"];
    store.settings.outputDeviceId = "dante";
    const done = store.testAudioOutput();
    store.settings.outputDeviceId = "speakers";
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(store.setupSnapshot.outputTest).toBeNull();
    store.settings.outputDeviceId = "dante";
    expect(store.setupSnapshot.outputTest).toBe("pass");
  });

  it("beeps only the output the operator picked", async () => {
    store.setAudioTestTarget("m2");
    await runTest();
    expect(beeped).toEqual(["ch 3 mono"]);
  });

  it("offers the picker with each feed named", () => {
    expect(store.audioTestTargets.map((t) => t.label)).toEqual([
      "All outputs",
      "Estonian — ch 1 mono",
      "Russian — ch 3 mono",
    ]);
  });

  // Setup's "sound out" is proof, and a beep on feed 1's channel proves
  // nothing about feed 2's cable.
  it("does not call setup's output done until every output has had the tone", async () => {
    store.setAudioTestTarget("m0");
    await runTest();
    expect(store.setupSnapshot.outputTest).toBeNull();
    expect(store.setupSnapshot.untestedOutputs).toEqual(["ch 3 mono"]);

    store.setAudioTestTarget("m2");
    await runTest();
    expect(store.setupSnapshot.outputTest).toBe("pass");
    expect(store.setupSnapshot.untestedOutputs).toEqual([]);
  });

  it("un-ticks the output step when a feed moves to an untested channel", async () => {
    await runTest();
    store.settings.feeds = [
      { targetLanguage: "et", output: "m0" },
      { targetLanguage: "ru", output: "m4" },
    ];
    expect(store.setupSnapshot.outputTest).toBeNull();
    expect(store.setupSnapshot.untestedOutputs).toEqual(["ch 5 mono"]);
  });
});

describe("AppStore — the paired remote", () => {
  let store: AppStore;
  let channel: FakeChannel;
  let settings: Settings;

  beforeEach(() => {
    let ticks = 1000;
    settings = new Settings(fakeStorage());
    // Off by default; these tests are about what phones may start.
    settings.phonesChooseLanguages = true;
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    channel = new FakeChannel();
    store = new AppStore({
      settings,
      audioElement: document.createElement("audio"),
      now: () => (ticks += 1000),
      signal: offlineSignal(),
      createRouter: silentRouter,
      sessionBudget: () => 3,
      createChannel: (slot, onChange) => {
        channel.targetLanguage = slot.targetLanguage;
        channel.onChange = onChange;
        return channel;
      },
    });
  });

  describe("setHold", () => {
    it("is an intent, so asking twice does not undo it", () => {
      // The whole reason the wire carries "be held" and not "toggle hold": a
      // message delivered twice over a data channel, or a double tap on a
      // laggy tablet, must not leave the session in the state nobody asked
      // for, mid-sermon, with no error anywhere.
      store.goLive();
      channel.drive({ state: { kind: "live" } });
      store.setHold(true);
      store.setHold(true);
      expect(channel.holds).toBe(1);
    });

    it("resumes only a feed that is actually held", () => {
      store.goLive();
      channel.drive({ state: { kind: "live" } });
      store.setHold(false);
      expect(channel.holds).toBe(0);
    });

    it("settles a disagreement between feeds instead of inverting it", () => {
      // A toggle applied to one holding feed and one live feed swapped them
      // into the opposite disagreement.
      const second = new FakeChannel();
      second.targetLanguage = "ru";
      second.state = { kind: "holding" };
      channel.state = { kind: "live" };
      store.goLive();
      store.channels.push(second);
      store.setHold(true);
      expect(channel.holds).toBe(1);
      expect(second.holds).toBe(0);
    });
  });

  describe("applyRemoteCommand", () => {
    it("refuses to go live on a console with no key, in words the operator can act on", () => {
      const bare = new AppStore({
        settings: new Settings(fakeStorage()),
        audioElement: null,
        signal: offlineSignal(),
      });
      expect(bare.applyRemoteCommand({ do: "arm" })).toBe("this console has no API key selected");
    });

    it("goes live, and refuses a second arm", () => {
      expect(store.applyRemoteCommand({ do: "arm" })).toBeNull();
      expect(channel.started).toBe(true);
      expect(store.applyRemoteCommand({ do: "arm" })).toBe("already live");
    });

    it("reports a Go Live that started nothing", () => {
      // Every enabled slot naming a language this build cannot speak: goLive
      // logs each one and starts none, and the remote must not be told it
      // worked.
      settings.feeds = [{ targetLanguage: "xx", output: "device" }];
      expect(store.applyRemoteCommand({ do: "arm" })).toBe(
        "no feed could be started — see the log",
      );
    });

    it("refuses hold, end and startFeed while nothing is running", () => {
      expect(store.applyRemoteCommand({ do: "hold", on: true })).toBe("not live");
      expect(store.applyRemoteCommand({ do: "end" })).toBe("not live");
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "ko" })).toBe("not live");
      expect(store.applyRemoteCommand({ do: "listeners", on: true })).toBe("not live");
    });

    it("ends a running session", () => {
      store.goLive();
      expect(store.applyRemoteCommand({ do: "end" })).toBeNull();
      expect(channel.stopped).toBe(true);
    });

    it("goes live at the stored volume, even when a sync replaced it after load", () => {
      // An account pull writes the church's level straight into storage; the
      // store must not go live at the value it read when the page opened.
      settings.defaultVolume = 0.3;
      store.goLive();
      expect(store.volume).toBeCloseTo(0.3);
    });

    it("adopts a pulled volume while idle, and not under a live service", () => {
      settings.defaultVolume = 0.6;
      store.account.onRemoteApplied?.(); // a token refresh or a lost write race
      expect(store.volume).toBeCloseTo(0.6);
      store.goLive();
      settings.defaultVolume = 0.2; // pulled mid-service
      store.account.onRemoteApplied?.();
      expect(store.volume).toBeCloseTo(0.6);
      store.stopLive();
      expect(store.volume).toBeCloseTo(0.2); // what the next Go Live will play
    });

    it("moves the volume and the gate whether or not anything is live", () => {
      // Both are ordinary operating controls, and both are persisted — an
      // operator who set them from the tablet must not find them reverted at
      // the desk.
      expect(store.applyRemoteCommand({ do: "volume", v: 0.4 })).toBeNull();
      expect(store.volume).toBeCloseTo(0.4);
      expect(settings.defaultVolume).toBeCloseTo(0.4);
      expect(store.applyRemoteCommand({ do: "gate", db: -45 })).toBeNull();
      expect(settings.inputFloorDb).toBe(-45);
      expect(store.applyRemoteCommand({ do: "gate", db: null })).toBeNull();
      expect(settings.inputFloorDb).toBeNull();
    });

    it("closes and reopens the listener room for this session only", () => {
      // Phones are always on (2026-12-11): Go Live opens the room, and a
      // close from the remote is not saved anywhere.
      store.goLive();
      expect(store.listenerRoom).not.toBeNull();
      expect(store.applyRemoteCommand({ do: "listeners", on: true })).toBe(
        "the room is already open",
      );
      expect(store.applyRemoteCommand({ do: "listeners", on: false })).toBeNull();
      expect(store.listenerRoom).toBeNull();
      expect(store.remoteSnapshot().listeners.enabled).toBe(false);
      expect(store.applyRemoteCommand({ do: "listeners", on: false })).toBe(
        "the room is not open",
      );
      expect(store.applyRemoteCommand({ do: "listeners", on: true })).toBeNull();
      expect(store.listenerRoom).not.toBeNull();
      expect(store.applyRemoteCommand({ do: "listeners", on: false })).toBeNull();

      // The next session opens it again.
      store.stopLive();
      store.goLive();
      expect(store.listenerRoom).not.toBeNull();
      expect(store.remoteSnapshot().listeners.enabled).toBe(true);
      expect(settings.storage.getItem("listenersEnabled")).toBeNull();
      store.stopLive();
    });

    it("says a refused phone room once, quietly, however many sessions run", async () => {
      const refusing = new SignalClient("/api/signal", async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { action: string };
        if (body.action === "claim-room") {
          return {
            ok: false,
            status: 402,
            headers: new Headers(),
            json: async () => ({ error: "no_plan" }),
          } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ offers: [] }) } as unknown as Response;
      });
      settings.fixedRoomCode = "J4K7PQ";
      const quiet = new AppStore({
        settings,
        audioElement: null,
        signal: refusing,
        createRouter: silentRouter,
        createChannel: (_slot, onChange) => {
          const c = new FakeChannel();
          c.onChange = onChange;
          return c;
        },
      });
      for (let i = 0; i < 2; i++) {
        quiet.goLive();
        await vi.waitFor(() => expect(quiet.listenerRoom).toBeNull());
        expect(quiet.phoneRoomRefused).not.toBeNull();
        expect(quiet.remoteSnapshot().listeners).toMatchObject({ enabled: false, room: "J4K7PQ" });
        quiet.stopLive();
      }
      const lines = quiet.errorLog.entries.filter((e) => /plan|cannot open/.test(e.message));
      expect(lines).toHaveLength(1);
      expect(lines[0]?.kind).toBe("state");
    });

    it("refuses a language this build cannot speak", () => {
      store.goLive();
      store.startListeners();
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "xx" })).toBe(
        "this build does not speak that language",
      );
    });

    it("refuses a language a configured slot already carries", () => {
      // Opening a second session for it would pay twice for one sermon AND
      // hide a broken headset feed behind a working phone one.
      store.goLive();
      store.startListeners();
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "en" })).toBe(
        "a configured feed already speaks it",
      );
    });

    it("never lets phones start more than a number the church set on an older build", () => {
      store.goLive(); // budget 3, one desk language: room for 2
      expect(store.onDemandLimit).toBe(2);
      settings.storage.setItem("onDemandFeedLimit", "1");
      expect(store.onDemandLimit).toBe(1);
      settings.storage.setItem("onDemandFeedLimit", "5");
      expect(store.onDemandLimit).toBe(2);
    });

    it("refuses a language when the church does not let phones choose", () => {
      settings.phonesChooseLanguages = false;
      store.goLive();
      store.startListeners();
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "ko" })).toBe(
        "the extra-feed limit (0) is reached",
      );
    });

    // An extra feed plays to phones only, and only the room's own tick ever
    // reaps one. Started with the room closed it billed until End Session.
    it("refuses an extra language while the phone room is closed", () => {
      store.goLive();
      store.closeRoom();
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "ko" })).toBe(
        "the phone room is closed — open it first",
      );
      expect(store.remoteSnapshot().startable).toEqual([]);
    });

    it("starts a language on request", () => {
      const extra = new FakeChannel();
      store = new AppStore({
        settings,
        audioElement: null,
        signal: offlineSignal(),
        createRouter: silentRouter,
        createChannel: (slot, onChange) => {
          channel.targetLanguage = slot.targetLanguage;
          channel.onChange = onChange;
          return channel;
        },
        createOnDemandChannel: (language, onChange) => {
          extra.targetLanguage = language;
          extra.onChange = onChange;
          return extra;
        },
      });
      store.goLive();
      store.startListeners();
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "ko" })).toBeNull();
      expect(extra.started).toBe(true);
      // Not awaited, so a second ask lands on the feed already starting.
      expect(store.applyRemoteCommand({ do: "startFeed", lang: "ko" })).toBe("already running");
    });

    // The church's tech team: re-patch from the remote when the laptop is busy.
    it("re-patches, adds and removes feeds from the remote", () => {
      store.outputChannelCount = 4;
      // One past the end adds.
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, enabled: true, lang: "ko" })).toBeNull();
      expect(store.applyRemoteCommand({ do: "feed", slot: 2, enabled: true, lang: "ja" })).toBeNull();
      expect(store.applyRemoteCommand({ do: "feed", slot: 0, output: "m3", cur: "en" })).toBeNull();
      expect(settings.feeds.map((f) => f.targetLanguage)).toEqual(["en", "ko", "ja"]);
      expect(settings.feeds[0]!.output).toBe("m3");
      expect(store.remoteSnapshot().setup?.slots[2]).toMatchObject({ enabled: true, language: "ja" });
      // Never the same language twice.
      expect(store.applyRemoteCommand({ do: "feed", slot: 2, lang: "ko", cur: "ja" })).toBe(
        "that language is already a feed",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 3, enabled: true, lang: "en" })).toBe(
        "that language is already a feed",
      );
      // Off removes — the feed it names, and only while it still speaks it, so
      // a double tap on Remove cannot take the next feed too.
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, enabled: false })).toBe(
        "say which language to remove",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, enabled: false, lang: "ko" })).toBeNull();
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, enabled: false, lang: "ko" })).toBe(
        "that feed has changed — look again and retry",
      );
      expect(settings.feeds.map((f) => f.targetLanguage)).toEqual(["en", "ja"]);
      expect(store.applyRemoteCommand({ do: "feed", slot: 5, lang: "ru" })).toBe("no such feed");
      // An edit names the language it expects there, like a removal. One
      // without it is an add from a list that has since grown, or an edit
      // from a stale one: either way the list moved under the remote.
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, output: "m2" })).toBe(
        "that feed has changed — look again and retry",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, enabled: true, lang: "ru" })).toBe(
        "that feed has changed — look again and retry",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, output: "m2", cur: "ko" })).toBe(
        "that feed has changed — look again and retry",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 1, output: "m2", cur: "ja" })).toBeNull();
    });

    it("refuses setup it cannot honour, in the operator's words", () => {
      store.outputChannelCount = 2;
      expect(store.applyRemoteCommand({ do: "feed", slot: 0, lang: "xx", cur: "en" })).toBe(
        "this build does not speak that language",
      );
      expect(store.applyRemoteCommand({ do: "feed", slot: 0, output: "m5", cur: "en" })).toBe(
        "the output device has no such channel",
      );
      expect(store.applyRemoteCommand({ do: "inputDevice", id: "gone" })).toBe(
        "that device is not connected to the console — try Refresh",
      );
      expect(store.applyRemoteCommand({ do: "inputChannel", ch: 3 })).toBe(
        "the input has 1 channel(s)",
      );
    });

    it("refuses setup while live, as the console's own Settings does", () => {
      store.goLive();
      expect(store.applyRemoteCommand({ do: "feed", slot: 0, lang: "ru", cur: "en" })).toBe(
        "end the session first — setup applies at the next Go Live",
      );
      expect(settings.feeds[0]!.targetLanguage).toBe("en");
      // Refresh too: it re-opens the devices the service is running on.
      expect(store.applyRemoteCommand({ do: "refreshDevices" })).toBe(
        "end the session first — setup applies at the next Go Live",
      );
    });

    it("holds further setup until a device change has finished re-counting channels", async () => {
      expect(store.applyRemoteCommand({ do: "refreshDevices" })).toBeNull();
      // Checked against the previous device's channels otherwise.
      expect(store.applyRemoteCommand({ do: "feed", slot: 0, lang: "ru", cur: "en" })).toBe(
        "the console is still checking the last change — try again in a moment",
      );
      await vi.waitFor(() =>
        expect(store.applyRemoteCommand({ do: "feed", slot: 0, lang: "ru", cur: "en" })).toBeNull(),
      );
      expect(settings.feeds[0]!.targetLanguage).toBe("ru");
    });

    it("does not go live from the remote on a device still being counted, and never waits for good", () => {
      vi.useFakeTimers();
      try {
        // A probe that never answers: a wedged driver, an open permission prompt.
        vi.spyOn(store as unknown as { listDevices(): Promise<void> }, "listDevices").mockReturnValue(
          new Promise(() => undefined),
        );
        expect(store.applyRemoteCommand({ do: "refreshDevices" })).toBeNull();
        expect(store.applyRemoteCommand({ do: "arm" })).toBe(
          "the console is still checking its audio devices — try again in a moment",
        );
        vi.advanceTimersByTime(10_001);
        expect(store.applyRemoteCommand({ do: "feed", slot: 0, lang: "ru", cur: "en" })).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("tells the remote when its device lists are not a real listing", async () => {
      // Before any listing, an empty list is not an unplugged cable either.
      expect(store.remoteSnapshot().setup).toMatchObject({ listing: "pending", inputs: [] });
      // No microphone access in this environment.
      await store.loadDevices();
      expect(store.remoteSnapshot().setup).toMatchObject({ listing: "refused", inputs: [] });
    });
  });

  describe("remoteSnapshot", () => {
    it("says the console is in standby, with its configured feeds shown", () => {
      const snapshot = store.remoteSnapshot();
      expect(snapshot.transport).toMatchObject({ kind: "idle", live: false, holding: false });
      // Routing is confirmable before Go Live rather than discovered during
      // the service.
      expect(snapshot.feeds).toHaveLength(1);
      expect(snapshot.feeds[0]).toMatchObject({ name: "English", stateWord: "standby" });
      expect(snapshot.output.state).toBe("standby");
      expect(snapshot.startable).toEqual([]);
    });

    it("carries the console's own warning sentences rather than re-deriving them", () => {
      // Two accounts of one fault is the thing this must not produce.
      store.settings.inputFloorDb = -30;
      const snapshot = store.remoteSnapshot();
      expect(snapshot.input.silenceRisk).toBe(store.inputSilenceRisk);
      expect(snapshot.input.silenceRisk).toContain("-30 dBFS");
    });

    it("reports the worst feed's state, not the first's", () => {
      const second = new FakeChannel();
      second.targetLanguage = "ru";
      channel.state = { kind: "live" };
      store.goLive();
      store.channels.push(second);
      second.state = { kind: "failed", message: "socket closed" };
      second.lastError = "socket closed";
      expect(store.remoteSnapshot().transport.kind).toBe("failed");
      expect(store.remoteSnapshot().transport.error).toContain("socket closed");
    });

    it("carries the reconnect attempt so the remote's tally can name it", () => {
      store.goLive();
      channel.drive({ state: { kind: "reconnecting", attempt: 4 } });
      expect(store.remoteSnapshot().transport).toMatchObject({
        kind: "reconnecting",
        attempt: 4,
      });
    });

    it("sends captions keyed by language, so the device can pick a feed itself", () => {
      store.goLive();
      channel.captions.lines = [{ id: 1, text: "Tere", isFinal: true }];
      expect(store.remoteSnapshot().captions).toEqual({
        en: [{ id: 1, text: "Tere", isFinal: true }],
      });
    });

    it("sends a log tail rather than the whole record", () => {
      for (let i = 0; i < 40; i++) store.errorLog.record(i, "state", `line ${i}`);
      const log = store.remoteSnapshot().log;
      expect(log).toHaveLength(LOG_TAIL);
      // Newest last, and it is the newest lines that are kept.
      expect(log[log.length - 1]?.message).toBe("line 39");
    });

    it("offers only languages it would actually start", () => {
      store.goLive();
      store.startListeners();
      const startable = store.remoteSnapshot().startable.map((s) => s.code);
      expect(startable.length).toBeGreaterThan(0);
      // Never a language already running, and never one on a configured slot.
      expect(startable).not.toContain("en");
    });

    it("names the extra feeds and their cost", () => {
      const extra = new FakeChannel();
      extra.targetLanguage = "ko";
      store.goLive();
      store.onDemand.set("ko", { channel: extra, idleSinceMs: null });
      const snapshot = store.remoteSnapshot();
      expect(snapshot.listeners.extra).toBe("Korean — 1/2 extra feeds");
      // A congregant's feed says where it actually goes: nowhere in the room.
      expect(snapshot.feeds.some((f) => f.onDemand === true && f.route.includes("phones"))).toBe(
        true,
      );
    });

    it("measures the OUTPUT reading over the configured feeds alone", () => {
      // A congregant's phone-only feed going quiet is not the house feed going
      // quiet, and must not turn the operator's OUTPUT readout red.
      const extra = new FakeChannel();
      extra.targetLanguage = "ko";
      extra.utterancesSpoken = 0;
      channel.state = { kind: "live" };
      channel.utterancesSpoken = 5;
      channel.lastUtteranceAtMs = 2000;
      store.goLive();
      store.onDemand.set("ko", { channel: extra, idleSinceMs: null });
      expect(store.configuredFeedFacts()).toHaveLength(1);
      expect(store.remoteSnapshot().output.detail).toContain("5 spoken");
    });

    it("includes 24-bucket activity traces while live and omits them in standby", () => {
      expect(store.remoteSnapshot().activity).toBeUndefined();
      store.inputStream = {} as MediaStream;
      const probe = vi.spyOn(store["inputProbe"], "read").mockReturnValue(-18);
      channel.state = { kind: "live" };
      store.goLive();
      channel.lastUtteranceAtMs = store["now"]() + 5000;
      store.sampleActivity();
      const snapshot = store.remoteSnapshot();
      expect(snapshot.activity).toBeDefined();
      expect(snapshot.activity!.speaker).toHaveLength(24);
      expect(snapshot.activity!.feeds.en).toHaveLength(24);
      expect(snapshot.activity!.speaker.some((n) => n > 0)).toBe(true);
      expect(snapshot.activity!.feeds.en?.some((n) => n > 0)).toBe(true);
      probe.mockRestore();
      store.stopLive();
    });
  });

  describe("remote control lifecycle", () => {
    it("is always on, with nothing to turn on first", () => {
      // The switch went 2026-12-11: the pairing key is what keeps a device out.
      settings.remoteEnabled = false;
      expect(settings.remoteEnabled).toBe(true);
      store.startRemote();
      expect(store.remoteRoom).toBe(settings.remoteRoom);
      expect(store.remoteCount).toBe(0);
      store.stopRemote();
    });

    it("forgets that a device paired when the devices are unpaired", () => {
      settings.remotePaired = true;
      store.unpairRemotes();
      expect(settings.remotePaired).toBe(false);
    });

    it("opens a control room of its own, not the listener room", () => {
      // The decision the whole design follows from: the first thing a remote
      // has to be able to do is go live, and the listener room does not exist
      // until the console already is.
      store.startRemote();
      expect(store.remoteRoom).toBe(settings.remoteRoom);
      expect(store.listenerRoom).toBeNull();
      store.stopRemote();
      expect(store.remoteRoom).toBeNull();
    });

    it("opens a fresh control room when another console holds its own", async () => {
      // A stopped instance used to stay in the store, so every later start was
      // a no-op and Settings read "Opening the control room…" forever; and the
      // fix its error named (re-pair) kept the same room, so could not work.
      let claims = 0;
      const taken = new SignalClient("/api/signal", async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { action: string };
        if (body.action === "claim-room" && claims++ === 0) {
          return {
            ok: false,
            status: 409,
            headers: new Headers(),
            json: async () => ({ error: "room_taken" }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ offers: [] }),
        } as unknown as Response;
      });
      const remoteSettings = new Settings(fakeStorage());
      const firstRoom = remoteSettings.remoteRoom;
      const firstKey = remoteSettings.remoteKey;
      const remoteStore = new AppStore({
        settings: remoteSettings,
        audioElement: document.createElement("audio"),
        signal: taken,
        createRouter: silentRouter,
      });
      remoteStore.startRemote();
      await vi.waitFor(() => expect(claims).toBe(2));
      expect(remoteSettings.remoteRoom).not.toBe(firstRoom);
      expect(remoteSettings.remoteKey).not.toBe(firstKey);
      expect(remoteStore.remoteRoom).toBe(remoteSettings.remoteRoom);
      expect(
        remoteStore.errorLog.entries.some((e) => e.message.includes("held by another console")),
      ).toBe(true);
      remoteStore.stopRemote();
    });

    it("unpairing rotates the key and writes it in the log", () => {
      store.startRemote();
      const before = settings.remoteKey;
      store.unpairRemotes();
      expect(settings.remoteKey).not.toBe(before);
      expect(store.errorLog.entries.some((e) => e.message.includes("unpaired"))).toBe(true);
      store.stopRemote();
    });

    it("waits for the sign-in before opening the control room, then opens it", async () => {
      // Found 2026-12-11: on a deployment with accounts the room was opened at
      // boot while the sign-in was still loading, its first request carried no
      // token, the server said "signed out", the room stopped itself — and
      // nothing opened it again once the sign-in arrived.
      const actions: string[] = [];
      const signal = new SignalClient("/api/signal", async (_url, init) => {
        actions.push((JSON.parse(String(init?.body)) as { action: string }).action);
        return { ok: true, status: 200, json: async () => ({ offers: [] }) } as unknown as Response;
      });
      const storage = fakeStorage();
      const remoteSettings = new Settings(storage);
      const account = new Account({ storage, client: null });
      account.state = { kind: "loading" };
      const remoteStore = new AppStore({
        settings: remoteSettings,
        audioElement: document.createElement("audio"),
        signal,
        account,
        createRouter: silentRouter,
      });
      remoteStore.startRemote();
      expect(remoteStore.remoteRoom).toBeNull();
      expect(actions).toEqual([]);

      account.state = { kind: "signed-in", church: { id: "c1", name: "Grace" }, email: "a@b.c" };
      account.onChange?.();
      expect(remoteStore.remoteRoom).toBe(remoteSettings.remoteRoom);
      await vi.waitFor(() => expect(actions).toContain("claim-room"));

      // A token refresh is an account change too, and must not open a second
      // room or restart the first.
      const room = remoteStore.remoteRoom;
      account.onChange?.();
      expect(remoteStore.remoteRoom).toBe(room);
      remoteStore.stopRemote();
    });

    it("opens the room again on a later sign-in after the server refused it", async () => {
      let refuse = true;
      let claims = 0;
      const signal = new SignalClient("/api/signal", async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { action: string };
        if (body.action === "claim-room") {
          claims += 1;
          if (refuse) {
            return {
              ok: false,
              status: 401,
              headers: new Headers(),
              json: async () => ({ error: "not_signed_in" }),
            } as unknown as Response;
          }
        }
        return { ok: true, status: 200, json: async () => ({ offers: [] }) } as unknown as Response;
      });
      const storage = fakeStorage();
      const remoteSettings = new Settings(storage);
      const account = new Account({ storage, client: null });
      account.state = { kind: "signed-in", church: { id: "c1", name: "Grace" }, email: "a@b.c" };
      const remoteStore = new AppStore({
        settings: remoteSettings,
        audioElement: document.createElement("audio"),
        signal,
        account,
        createRouter: silentRouter,
      });
      remoteStore.startRemote();
      await vi.waitFor(() => expect(remoteStore.remoteRoom).toBeNull());
      expect(claims).toBe(1);

      account.state = { kind: "signed-out" };
      account.onChange?.();
      refuse = false;
      account.state = { kind: "signed-in", church: { id: "c1", name: "Grace" }, email: "a@b.c" };
      account.onChange?.();
      expect(remoteStore.remoteRoom).toBe(remoteSettings.remoteRoom);
      await vi.waitFor(() => expect(claims).toBe(2));
      remoteStore.stopRemote();
    });

    it("is safe to start twice and stop twice", () => {
      store.startRemote();
      store.startRemote();
      store.stopRemote();
      expect(() => store.stopRemote()).not.toThrow();
    });
  });
});

describe("AppStore — the stored event log", () => {
  /// A signed-in console whose account records what it is asked to store.
  function rig(options: { signedIn?: boolean } = {}) {
    const storage = fakeStorage();
    const settings = new Settings(storage);
    settings.geminiKeys.selectedId = settings.geminiKeys.add("Test", "AIza-test").id;
    const account = new Account({ storage, client: null });
    const sent: { churchId: string; batch: HeldEvent[] }[] = [];
    account.storeEvents = async (churchId, batch) => {
      sent.push({ churchId, batch });
      return "stored";
    };
    const signIn = (id = "c1") => {
      account.state = { kind: "signed-in", church: { id, name: "Example Church" }, email: "operator@example.org" };
      account.onChange?.();
    };
    const signOut = () => {
      account.state = { kind: "signed-out" };
      account.onChange?.();
    };
    const channel = new FakeChannel();
    let ticks = 1000;
    const store = new AppStore({
      signal: offlineSignal(),
      settings,
      account,
      audioElement: document.createElement("audio"),
      now: () => (ticks += 1000),
      createChannel: (slot, onChange) => {
        channel.targetLanguage = slot.targetLanguage;
        channel.onChange = onChange;
        return channel;
      },
    });
    if (options.signedIn !== false) signIn();
    const lines = () => sent.flatMap((s) => s.batch);
    return { store, account, channel, sent, lines, signIn, signOut, storage };
  }
  const settled = () => new Promise((r) => setTimeout(r, 0));

  it("stores a whole session under one id, headed by what was started, when the session ends", async () => {
    const { store, channel, sent, lines } = rig();
    store.goLive();
    channel.drive({ state: { kind: "live" } });
    channel.drive({ lastError: "Gemini socket closed (1011)" });
    expect(sent).toHaveLength(0); // batched, not one request per line
    store.stopLive();
    await settled();

    const stored = lines();
    expect(stored[0]!.message).toMatch(/^session started: English — own key, console \d/);
    expect(stored.map((e) => e.message)).toContain("English: Gemini socket closed (1011)");
    expect(stored.at(-1)!.message).toBe("session ended");
    const ids = new Set(stored.map((e) => e.sessionId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.every((s) => s.churchId === "c1")).toBe(true);
    expect(store.eventOutbox.pending).toBe(0);
  });

  it("gives the next session a different id, and lines between sessions none", async () => {
    const { store, lines } = rig();
    store.goLive();
    store.stopLive();
    store.errorLog.record(5, "device", "between services");
    store.goLive();
    store.stopLive();
    await settled();
    await store.eventOutbox.flush();

    const stored = lines();
    const between = stored.find((e) => e.message === "between services")!;
    expect(between.sessionId).toBeNull();
    const ids = new Set(stored.filter((e) => e.sessionId !== null).map((e) => e.sessionId));
    expect(ids.size).toBe(2);
  });

  it("keeps more than the screen does: the 51st line is stored though the log shows 50", async () => {
    const { store, lines } = rig();
    for (let n = 0; n < 60; n++) store.errorLog.record(n, "state", `line ${n}`);
    expect(store.errorLog.entries).toHaveLength(50);
    await store.eventOutbox.flush();
    expect(lines()).toHaveLength(60);
  });

  it("still stores a line the operator cleared off the screen", async () => {
    const { store, lines } = rig();
    store.errorLog.record(1, "error", "the one that mattered");
    store.errorLog.clear();
    await store.eventOutbox.flush();
    expect(lines().map((e) => e.message)).toEqual(["the one that mattered"]);
  });

  it("records a session that outlives its sign-in, and sends it when the account is back", async () => {
    const { store, sent, lines, signIn, signOut } = rig();
    store.goLive();
    signOut();
    store.errorLog.record(1, "error", "written while signed out");
    store.stopLive();
    await settled();
    expect(sent).toHaveLength(0);
    expect(store.eventOutbox.pending).toBeGreaterThan(0);

    signIn();
    await settled();
    expect(lines().map((e) => e.message)).toContain("written while signed out");
    expect(store.eventOutbox.pending).toBe(0);
  });

  /// THE ONE THAT MATTERS. A session's organization used to follow the
  /// account: sign in as someone else while a service ran and the rest of
  /// that service's log was filed, under its own session id, where the
  /// newcomer's operators could read it.
  it("keeps a running session's lines with the organization that started it, whoever signs in meanwhile", async () => {
    const { store, sent, signIn, signOut } = rig();
    store.goLive();
    signOut();
    signIn("c2");
    store.errorLog.record(1, "error", "Korean: stalled");
    store.stopLive();
    await settled();
    // Nothing of it goes to c2, which is who is signed in.
    expect(sent).toHaveLength(0);
    const held = store.eventOutbox.pending;
    expect(held).toBeGreaterThanOrEqual(3);

    // Outside the session, c2's own lines are c2's.
    store.errorLog.record(2, "state", "theirs");
    await store.eventOutbox.flush();
    expect(sent.flatMap((s) => s.batch).map((e) => e.message)).toEqual(["theirs"]);
    expect(sent.every((s) => s.churchId === "c2")).toBe(true);

    // And the session is delivered whole when its own organization is back.
    signOut();
    signIn("c1");
    await settled();
    const ours = sent.filter((s) => s.churchId === "c1").flatMap((s) => s.batch);
    expect(ours.map((e) => e.message)).toContain("Korean: stalled");
    expect(ours.at(-1)!.message).toBe("session ended");
    expect(new Set(ours.map((e) => e.sessionId)).size).toBe(1);
    expect(store.eventOutbox.pending).toBe(0);
  });

  it("does not hand a signed-out session to a different organization that signs in next", async () => {
    const { store, sent, signIn, signOut } = rig();
    store.errorLog.record(1, "state", "ours");
    signOut();
    signIn("c2");
    await settled();
    expect(sent).toHaveLength(0);
    expect(store.eventOutbox.pending).toBe(1);
  });

  it("keeps nothing written at the sign-in door once the session is over", async () => {
    const { store, signIn, signOut, sent } = rig();
    store.goLive();
    signOut();
    store.stopLive();
    await new Promise((r) => setTimeout(r, 0));
    const held = store.eventOutbox.pending;
    // Whoever is at the laptop now has not said who they are.
    store.errorLog.record(1, "device", "device access denied");
    expect(store.eventOutbox.pending).toBe(held);
    signIn("c2");
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(0);
  });

  it("stores nothing for a console that has never had an account", async () => {
    const { store, sent, storage } = rig({ signedIn: false });
    store.goLive();
    store.stopLive();
    await settled();
    expect(sent).toHaveLength(0);
    expect(store.eventOutbox.pending).toBe(0);
    expect(storedEvents(storage)).toHaveLength(0);
  });

  it("survives a reload: lines not yet sent are sent by the next page", async () => {
    const first = rig();
    first.account.storeEvents = async () => "retry";
    first.store.errorLog.record(1, "error", "the stall");
    await first.store.eventOutbox.flush();
    first.store.eventOutbox.release(); // what the page does as it unloads

    const settings = new Settings(first.storage);
    const account = new Account({ storage: first.storage, client: null });
    const sent: HeldEvent[] = [];
    account.storeEvents = async (_church, batch) => {
      sent.push(...batch);
      return "stored";
    };
    const reloaded = new AppStore({
      signal: offlineSignal(),
      settings,
      account,
      audioElement: document.createElement("audio"),
    });
    account.state = { kind: "signed-in", church: { id: "c1", name: "Example Church" }, email: "operator@example.org" };
    account.onChange?.();
    await settled();
    expect(sent.map((e) => e.message)).toEqual(["the stall"]);
    expect(reloaded.eventOutbox.pending).toBe(0);
  });

  it("goes on with the service when storing throws", () => {
    const { store, account } = rig();
    account.storeEvents = async () => {
      throw new Error("boom");
    };
    expect(() => {
      store.goLive();
      store.stopLive();
    }).not.toThrow();
  });
});
