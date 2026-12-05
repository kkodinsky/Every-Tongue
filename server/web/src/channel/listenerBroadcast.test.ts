import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTACT_EMAIL } from "../lib/site";
import {
  CANT_HEAR_WINDOW_MS,
  CAPTION_CHANNEL,
  ListenerBroadcast,
  MAX_LISTENERS,
  ROOM_FULL_ANSWER,
  type ListenerFeed,
} from "./listenerBroadcast";
import { SignalError, type PendingOffer, type RoomFeed } from "../lib/signaling";
import type { CaptionLine } from "../lib/captionBuffer";
import type { KeyValueStorage } from "../lib/settings";

/// Stands in for the console's localStorage, where the room secret lives
/// between restarts. Shared between two harnesses to play a console that
/// crashed and was reopened on the same laptop.
function fakeStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

/// The phone's caption channel. Records what was written so tests can assert on
/// the payload, and can be closed or made to throw like a real one on a phone
/// that has walked out of range.
class FakeDataChannel {
  readyState: RTCDataChannelState = "open";
  readonly sent: string[] = [];
  throwOnSend = false;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly label = CAPTION_CHANNEL) {}
  send(data: string): void {
    if (this.throwOnSend) throw new Error("channel gone");
    this.sent.push(data);
  }
  /// What a phone does on coming back from a locked screen.
  receive(data: string): void {
    this.onmessage?.({ data });
  }
}

/// Minimal stand-in for RTCPeerConnection — enough to drive the join handshake
/// and to fire connection-state changes on demand.
class FakePeer {
  connectionState: RTCPeerConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null;
  readonly added: { track: MediaStreamTrack; stream: MediaStream | undefined }[] = [];
  closed = false;

  addTrack(track: MediaStreamTrack, stream?: MediaStream) {
    this.added.push({ track, stream });
  }
  async setRemoteDescription() {}
  async createAnswer() {
    return { type: "answer" as const, sdp: "v=0 answer" };
  }
  async setLocalDescription() {
    this.localDescription = { sdp: "v=0 answer" };
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.closed = true;
  }
  transitionTo(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  /// What a phone that wants to read along does after the handshake.
  openCaptions(label = CAPTION_CHANNEL): FakeDataChannel {
    const channel = new FakeDataChannel(label);
    this.ondatachannel?.({ channel });
    return channel;
  }
}

function feed(language: string): ListenerFeed {
  const track = { kind: "audio" } as MediaStreamTrack;
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  return { language, stream };
}

function harness(
  options: {
    feeds?: ListenerFeed[];
    offers?: PendingOffer[][];
    languages?: RoomFeed[] | (() => RoomFeed[]);
    publishFails?: boolean;
    captions?: (language: string) => CaptionLine[];
    startFeed?: (language: string) => Promise<ListenerFeed | null>;
    onTick?: () => void;
    storage?: KeyValueStorage | null;
    /// What the server says to claim-room. Default: the room is ours.
    claim?: () => Promise<void>;
    /// Whether release-room fails, as it would with the store down at stop.
    releaseFails?: boolean;
    /// The signed-in token, and what the relay endpoint answers.
    relayAuth?: () => string | null;
    relay?: () => RTCIceServer[] | null;
    /// Records a permanent code as the organization's (account.bindRoomCode).
    bindCode?: (room: string, host: string) => Promise<unknown>;
    onCantHear?: (language: string) => void;
    now?: () => number;
  } = {},
) {
  const peers: FakePeer[] = [];
  const errors: string[] = [];
  const answers: { peer: string; sdp: string; host?: string }[] = [];
  const published: RoomFeed[][] = [];
  const offerQueue = [...(options.offers ?? [])];
  const signal = {
    claimRoom: vi.fn(async (_room: string, _host: string) => options.claim?.()),
    releaseRoom: vi.fn(async (_room: string, _host: string) => {
      if (options.releaseFails) throw new Error("store down");
    }),
    pullOffers: vi.fn(async (_room: string, _host?: string) => offerQueue.shift() ?? []),
    sendAnswer: vi.fn(async (_room: string, peer: string, sdp: string, host?: string) => {
      answers.push({ peer, sdp, ...(host ? { host } : {}) });
    }),
    relayServers: vi.fn(async (_room: string, _host: string, _auth: string) => options.relay?.() ?? null),
    publishFeeds: vi.fn(async (_room: string, feeds: RoomFeed[], _host?: string) => {
      if (options.publishFails) throw new Error("store down");
      published.push(feeds);
    }),
  };
  const languages = options.languages ?? [{ code: "en", name: "English" }];
  const broadcast = new ListenerBroadcast({
    signal: signal as never,
    feeds: async () => options.feeds ?? [feed("en")],
    languages: () => (typeof languages === "function" ? languages() : languages),
    captions: options.captions ?? (() => []),
    ...(options.startFeed ? { startFeed: options.startFeed } : {}),
    ...(options.onTick ? { onTick: options.onTick } : {}),
    ...(options.bindCode ? { bindCode: options.bindCode } : {}),
    ...(options.relayAuth ? { relayAuth: options.relayAuth } : {}),
    ...(options.onCantHear ? { onCantHear: options.onCantHear } : {}),
    ...(options.now ? { now: options.now } : {}),
    // No browser here, so a test that does not care gets no storage at all —
    // the console then mints a fresh secret per start, which is the fallback
    // a real console without localStorage takes too.
    storage: options.storage === undefined ? null : options.storage,
    onChange: () => {},
    onError: (m) => errors.push(m),
    createPeer: () => {
      const peer = new FakePeer();
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  return { broadcast, peers, errors, answers, signal, published };
}

const offer = (peer: string, lang?: string): PendingOffer => ({
  peer,
  sdp: "v=0 offer",
  ...(lang ? { lang } : {}),
});

/// The poll loop and the join both await; this drains enough microtask and
/// timer turns for a round to complete.
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(200);
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ListenerBroadcast", () => {
  // A slot is for a phone that connects. An offer with nobody behind it used
  // to hold one for as long as ICE took to give up — if it ever did.
  it("gives back the slot of a phone that never connects", async () => {
    const { broadcast, peers } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(2);
    // Connected, then riding out a wifi blip at the moment the timer fires:
    // still a listener. Only the one that never connected is an empty offer.
    peers[0]!.transitionTo("connected");
    peers[0]!.transitionTo("disconnected");

    await vi.advanceTimersByTimeAsync(45_000);
    expect(broadcast.listenerCount).toBe(1);
    expect(broadcast.listeners[0]?.peer).toBe("aaaaaaaa");
    broadcast.stop();
  });

  it("opens a room with a code and reports no listeners yet", () => {
    const { broadcast } = harness();
    const room = broadcast.start();
    expect(room).toMatch(/^[A-Z0-9]{6}$/);
    expect(broadcast.room).toBe(room);
    expect(broadcast.listenerCount).toBe(0);
    broadcast.stop();
  });

  it("keeps the same room across repeated starts", () => {
    const { broadcast } = harness();
    expect(broadcast.start()).toBe(broadcast.start());
    broadcast.stop();
  });

  // A printed QR is only worth printing if the code on it is the code the
  // console actually opens.
  it("opens the church's permanent code when one is given", () => {
    const { broadcast } = harness();
    expect(broadcast.start("j4k7pq")).toBe("J4K7PQ");
    broadcast.stop();
  });

  // A saved code that can't be used must not take the room down with it: the
  // service still needs listeners, just on a code nobody printed.
  it("falls back to a random code when the given one is unusable", () => {
    const { broadcast } = harness();
    const room = broadcast.start("not a code");
    expect(room).toMatch(/^[A-Z0-9]{6}$/);
    broadcast.stop();
    expect(harness().broadcast.start(null)).toMatch(/^[A-Z0-9]{6}$/);
  });

  it("answers a joining listener and attaches the track WITH its stream", async () => {
    const { broadcast, peers, answers } = harness({ offers: [[offer("aaaaaaaa")]] });
    broadcast.start();
    await settle();

    expect(answers).toEqual([{ peer: "aaaaaaaa", sdp: "v=0 answer", host: expect.any(String) }]);
    expect(broadcast.listenerCount).toBe(1);
    // addTrack without a stream makes the receiver's ontrack fire with an empty
    // streams array: audio decodes, stats look healthy, nothing is ever heard.
    expect(peers[0]?.added[0]?.stream).toBeDefined();
    broadcast.stop();
  });

  it("serves the language the listener asked for", async () => {
    const { broadcast } = harness({
      feeds: [feed("en"), feed("ru")],
      offers: [[offer("aaaaaaaa", "ru")]],
    });
    broadcast.start();
    await settle();
    expect(broadcast.listeners[0]?.language).toBe("ru");
    broadcast.stop();
  });

  // An older client sends no language at all, and the first feed is the only
  // sensible thing to give it.
  it("falls back to the first feed when no language was asked for", async () => {
    const { broadcast } = harness({
      feeds: [feed("en"), feed("ru")],
      offers: [[offer("bbbbbbbb")]],
    });
    broadcast.start();
    await settle();
    expect(broadcast.listeners.map((l) => l.language)).toEqual(["en"]);
    broadcast.stop();
  });

  // The reversal of 2026-08-30. A listener who NAMED a language used to be
  // handed the first feed instead when there was none for it — a Korean
  // congregant on a live panel reading "You're listening in 한국어" over an
  // English sermon. The phone now has a state that says their language could
  // not be started, so refusing is the honest answer and a dropped peer is what
  // gets them there.
  it("refuses rather than serving a language the listener did not ask for", async () => {
    const { broadcast, errors } = harness({
      feeds: [feed("en"), feed("ru")],
      offers: [[offer("aaaaaaaa", "ko")]],
    });
    broadcast.start();
    await settle();
    expect(broadcast.listeners).toEqual([]);
    expect(errors.join(" ")).toContain("aaaaaaaa");
    broadcast.stop();
  });

  it("starts a feed for a language the slots do not cover", async () => {
    const started: string[] = [];
    const { broadcast, answers } = harness({
      feeds: [feed("en")],
      offers: [[offer("aaaaaaaa", "ko")]],
      startFeed: async (language) => {
        started.push(language);
        return feed(language);
      },
    });
    broadcast.start();
    await settle();
    expect(started).toEqual(["ko"]);
    expect(answers.map((a) => a.peer)).toEqual(["aaaaaaaa"]);
    expect(broadcast.listeners.map((l) => l.language)).toEqual(["ko"]);
    broadcast.stop();
  });

  // A slot already speaking the language must never cause a second session in
  // it: the phone rides the feed the headsets are on.
  it("never starts a feed for a language a slot already speaks", async () => {
    const started: string[] = [];
    const { broadcast } = harness({
      feeds: [feed("en"), feed("ru")],
      offers: [[offer("aaaaaaaa", "ru")]],
      startFeed: async (language) => {
        started.push(language);
        return feed(language);
      },
    });
    broadcast.start();
    await settle();
    expect(started).toEqual([]);
    expect(broadcast.listeners.map((l) => l.language)).toEqual(["ru"]);
    broadcast.stop();
  });

  it("drops the peer when the console refuses to start the language", async () => {
    const { broadcast, peers } = harness({
      feeds: [feed("en")],
      offers: [[offer("aaaaaaaa", "ko")]],
      startFeed: async () => null,
    });
    broadcast.start();
    await settle();
    expect(broadcast.listeners).toEqual([]);
    // Closed, not merely forgotten — a peer left open holds a listener slot.
    expect(peers[0]?.closed).toBe(true);
    broadcast.stop();
  });

  // The sweep that stops feeds nobody is listening to rides this tick. A fault
  // in it must never be able to stop the console pulling offers, which would
  // close the room to new listeners while the headsets carried on.
  it("keeps polling when the tick callback throws", async () => {
    const { broadcast, signal } = harness({
      offers: [[], [offer("aaaaaaaa")]],
      onTick: () => {
        throw new Error("sweep exploded");
      },
    });
    broadcast.start();
    await settle();
    expect(signal.pullOffers.mock.calls.length).toBeGreaterThan(1);
    expect(broadcast.listenerCount).toBe(1);
    broadcast.stop();
  });

  it("serves many listeners from one room", async () => {
    const { broadcast } = harness({
      offers: [[offer("aaaaaaaa"), offer("bbbbbbbb"), offer("cccccccc")]],
    });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(3);
    broadcast.stop();
  });

  it("drops a listener whose connection fails, without disturbing the others", async () => {
    const { broadcast, peers } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(2);

    peers[0]!.transitionTo("failed");

    expect(broadcast.listenerCount).toBe(1);
    expect(peers[0]?.closed).toBe(true);
    expect(peers[1]?.closed).toBe(false);
    broadcast.stop();
  });

  // One phone on a bad network must never stall the loop for everyone else.
  it("contains a failing join and keeps serving later listeners", async () => {
    const { broadcast, errors } = harness({
      offers: [[offer("aaaaaaaa")], [offer("bbbbbbbb")]],
      feeds: [],
    });
    broadcast.start();
    await settle();
    expect(errors.join(" ")).toContain("failed to join");
    expect(broadcast.listenerCount).toBe(0);
    broadcast.stop();
  });

  it("refuses listeners past the cap instead of degrading everyone", async () => {
    const many = Array.from({ length: MAX_LISTENERS + 3 }, (_, i) =>
      offer(i.toString(16).padStart(8, "0")),
    );
    const { broadcast, errors, answers } = harness({ offers: [many] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(MAX_LISTENERS);
    expect(errors.some((e) => e.includes("listener limit reached"))).toBe(true);
    // The three it could not seat are told so, rather than left to time out
    // and conclude the event never started.
    const refused = answers.filter((a) => a.sdp === ROOM_FULL_ANSWER).map((a) => a.peer);
    expect(refused).toEqual(many.slice(MAX_LISTENERS).map((o) => o.peer));
    broadcast.stop();
  });

  it("asks for the relay for every room holder, signed in or signed out", async () => {
    const relay = [{ urls: ["turn:turn.example.com:3478"], username: "u", credential: "c" }];
    const signedOut = harness({ relay: () => relay });
    const roomA = signedOut.broadcast.start();
    await settle();
    expect(signedOut.signal.relayServers).toHaveBeenCalledWith(roomA, expect.any(String), undefined);
    expect(signedOut.broadcast.hasRelay).toBe(true);
    signedOut.broadcast.stop();
    expect(signedOut.broadcast.hasRelay).toBe(false);

    const signedIn = harness({ relayAuth: () => "token", relay: () => relay });
    const roomB = signedIn.broadcast.start();
    await settle();
    expect(signedIn.signal.relayServers).toHaveBeenCalledWith(roomB, expect.any(String), "token");
    expect(signedIn.broadcast.hasRelay).toBe(true);
    signedIn.broadcast.stop();
    expect(signedIn.broadcast.hasRelay).toBe(false);
  });

  it("asks again after a miss instead of running the event without a relay", async () => {
    let answer: RTCIceServer[] | null = null;
    const { broadcast, signal } = harness({
      relayAuth: () => "token",
      relay: () => answer,
    });
    broadcast.start();
    await settle();
    expect(signal.relayServers).toHaveBeenCalledTimes(1);
    expect(broadcast.hasRelay).toBe(false);
    answer = [{ urls: ["turn:turn.example.com:3478"] }];
    await vi.advanceTimersByTimeAsync(61_000);
    expect(signal.relayServers).toHaveBeenCalledTimes(2);
    expect(broadcast.hasRelay).toBe(true);
    broadcast.stop();
  });

  it("keeps polling through a transient signalling failure", async () => {
    const { broadcast, errors, signal } = harness();
    signal.pullOffers
      .mockRejectedValueOnce(new SignalError("boom", "store_error"))
      .mockResolvedValue([]);
    broadcast.start();
    await settle();
    expect(errors.some((e) => e.includes("listener signalling failed"))).toBe(true);
    // Still live: a blip in the store must not end the room.
    expect(broadcast.room).not.toBeNull();
    expect(signal.pullOffers.mock.calls.length).toBeGreaterThan(1);
    broadcast.stop();
  });

  // The plan, pass or trial ran out while the console stayed open: the room's
  // re-check refuses, but billing never ends an event in the middle.
  it("keeps the phones already listening when the plan re-check refuses", async () => {
    const { broadcast, errors, peers, signal } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(2);
    signal.pullOffers.mockRejectedValue(new SignalError("no plan", "no_plan"));
    await settle();
    expect(broadcast.room).not.toBeNull();
    expect(broadcast.listenerCount).toBe(2);
    expect(peers.some((p) => p.closed)).toBe(false);
    expect(errors.filter((e) => e.includes("plan has ended"))).toHaveLength(1);
    broadcast.stop();
  });

  it("gives the room up when the plan re-check refuses and nobody is listening", async () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { broadcast, errors, signal } = harness();
    signal.pullOffers.mockRejectedValue(new SignalError("no plan", "no_plan"));
    broadcast.start();
    await settle();
    expect(broadcast.room).toBeNull();
    // Billing off (the default): no plan to name.
    expect(errors.some((e) => e.includes("cannot open a phone room"))).toBe(true);
    expect(errors.some((e) => e.includes("plan"))).toBe(false);
  });

  it("stops and explains when the deployment has new phone rooms turned off", async () => {
    const { broadcast, errors, signal } = harness();
    signal.pullOffers.mockRejectedValue(new SignalError("off", "signalling_disabled"));
    broadcast.start();
    await settle();
    expect(broadcast.room).toBeNull();
    expect(errors.some((e) => e.includes("not opening new phone rooms"))).toBe(true);
  });

  it("keeps the phones already listening when new phone rooms are turned off", async () => {
    const { broadcast, errors, peers, signal } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(2);
    signal.pullOffers.mockRejectedValue(new SignalError("off", "signalling_disabled"));
    await settle();
    expect(broadcast.room).not.toBeNull();
    expect(broadcast.listenerCount).toBe(2);
    expect(peers.some((p) => p.closed)).toBe(false);
    expect(errors.filter((e) => e.includes("not opening new phone rooms"))).toHaveLength(1);
    broadcast.stop();
  });

  it("explains a claim refused because new phone rooms are off, or unconfirmed", async () => {
    const off = harness();
    off.signal.claimRoom.mockRejectedValue(new SignalError("off", "signalling_disabled"));
    off.broadcast.start();
    await settle();
    expect(off.broadcast.room).toBeNull();
    expect(off.errors.some((e) => e.includes("not opening new phone rooms"))).toBe(true);

    const unsure = harness();
    unsure.signal.claimRoom.mockRejectedValue(new SignalError("unconfirmed", "binding_unconfirmed"));
    unsure.broadcast.start();
    await settle();
    expect(unsure.broadcast.room).not.toBeNull();
    expect(unsure.errors.filter((e) => e.includes("could not confirm"))).toHaveLength(1);
    expect(unsure.errors.some((e) => e.includes("running unclaimed"))).toBe(false);
    unsure.broadcast.stop();
  });

  it("says once, and backs off, while the room code's owner cannot be confirmed", async () => {
    const { broadcast, errors, signal } = harness();
    signal.pullOffers.mockRejectedValue(new SignalError("unconfirmed", "binding_unconfirmed"));
    broadcast.start();
    await settle();
    await settle();
    expect(broadcast.room).not.toBeNull();
    expect(errors.filter((e) => e.includes("could not confirm"))).toHaveLength(1);
    expect(errors.some((e) => e.includes("listener signalling failed"))).toBe(false);
    // The slow pace, not one refused poll a second.
    expect(signal.pullOffers.mock.calls.length).toBe(1);
    broadcast.stop();
  });

  // The one signalling failure that cannot resolve itself.
  it("stops and explains when the store is not provisioned", async () => {
    const { broadcast, errors, signal } = harness();
    signal.pullOffers.mockRejectedValue(new SignalError("nope", "not_configured"));
    broadcast.start();
    await settle();
    expect(broadcast.room).toBeNull();
    expect(errors.some((e) => e.includes("signalling store"))).toBe(true);
  });

  it("closes every peer on stop and can be stopped twice", async () => {
    const { broadcast, peers } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start();
    await settle();

    broadcast.stop();

    expect(broadcast.listenerCount).toBe(0);
    expect(broadcast.room).toBeNull();
    expect(peers.every((p) => p.closed)).toBe(true);
    expect(() => broadcast.stop()).not.toThrow();
  });

  // The phone's picker is built from this, so a room that is serving Russian
  // and Estonian has to say so — a fixed list offers languages nobody speaks.
  it("publishes the languages it is broadcasting", async () => {
    const languages = [
      { code: "ru", name: "Russian" },
      { code: "et", name: "Estonian" },
    ];
    const { broadcast, published } = harness({ languages });
    broadcast.start();
    await settle();
    expect(published[0]).toEqual(languages);
    broadcast.stop();
  });

  it("does not re-publish an unchanged list on every poll", async () => {
    const { broadcast, published } = harness();
    broadcast.start();
    await settle();
    // Many poll rounds have run; the list never changed, so one publish.
    expect(published).toHaveLength(1);
    broadcast.stop();
  });

  it("publishes again when the languages change mid-service", async () => {
    let languages = [{ code: "ru", name: "Russian" }];
    const { broadcast, published } = harness({ languages: () => languages });
    broadcast.start();
    await settle();
    languages = [
      { code: "ru", name: "Russian" },
      { code: "et", name: "Estonian" },
    ];
    await settle();
    expect(published).toHaveLength(2);
    expect(published[1]).toHaveLength(2);
    broadcast.stop();
  });

  // Strictly additive: this whole feature reads a tap and must never be able to
  // break the thing it taps. A store that refuses the language list has to
  // leave a room that is already serving audio completely alone.
  it("keeps answering joins when publishing the languages fails", async () => {
    const { broadcast, answers, errors } = harness({
      offers: [[offer("aaaaaaaa")]],
      publishFails: true,
    });
    broadcast.start();
    await settle();
    expect(answers.map((a) => a.peer)).toEqual(["aaaaaaaa"]);
    // Not surfaced to the operator: one line a minute would bury the events
    // that actually need reading in the booth.
    expect(errors).toEqual([]);
    broadcast.stop();
  });

  it("publishes nothing when there are no languages yet", async () => {
    const { broadcast, published, signal } = harness({ languages: [] });
    broadcast.start();
    await settle();
    expect(published).toEqual([]);
    // Still polling for joins — an empty language list is not a broken room.
    expect(signal.pullOffers.mock.calls.length).toBeGreaterThan(0);
    broadcast.stop();
  });

  // Reading along instead of listening: a congregant with no earbuds follows
  // the service in text, so the words have to reach the phone that asked.
  it("sends a reading listener the captions for the language it joined in", async () => {
    const lines: CaptionLine[] = [{ id: 0, text: "В начале было Слово.", isFinal: true }];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "ru")]],
      feeds: [feed("ru")],
      captions: (language) => (language === "ru" ? lines : []),
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    expect(channel.sent.map((s) => JSON.parse(s))).toContainEqual({
      lines,
      sessionId: expect.any(String),
    });
    broadcast.stop();
  });

  it("gives each listener its own language, not the first feed's", async () => {
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "ru"), offer("bbbbbbbb", "et")]],
      feeds: [feed("ru"), feed("et")],
      captions: (language) => [{ id: 0, text: `line in ${language}`, isFinal: true }],
    });
    broadcast.start();
    await settle();
    const ru = peers[0]!.openCaptions();
    const et = peers[1]!.openCaptions();
    await settle();
    expect(ru.sent.join()).toContain("line in ru");
    expect(ru.sent.join()).not.toContain("line in et");
    expect(et.sent.join()).toContain("line in et");
    broadcast.stop();
  });

  it("does not resend unchanged captions, so a reader's scroll is left alone", async () => {
    const lines: CaptionLine[] = [{ id: 0, text: "steady", isFinal: true }];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => lines,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    // Many poll rounds have passed; the text never changed.
    expect(channel.sent).toHaveLength(1);
    broadcast.stop();
  });

  // A phone back from a locked screen may have missed messages it was never
  // told about, and the no-resend rule would leave it stale until somebody
  // spoke again. Asking must produce the current text immediately.
  it("resends on request, so a phone back from a locked screen catches up", async () => {
    const lines: CaptionLine[] = [{ id: 0, text: "unchanged", isFinal: true }];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => lines,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    expect(channel.sent).toHaveLength(1);

    channel.receive(JSON.stringify({ resync: true }));
    await settle();
    // Same text, sent again — the phone asked, so the skip is deliberately
    // bypassed rather than trusting an earlier send that may never have landed.
    expect(channel.sent).toHaveLength(2);
    expect(JSON.parse(channel.sent[1]!)).toEqual({
      lines,
      sessionId: expect.any(String),
    });
    broadcast.stop();
  });

  it("ignores repeated resync requests from the same peer within the cooldown window", async () => {
    let clock = 10_000;
    const lines: CaptionLine[] = [{ id: 0, text: "steady", isFinal: true }];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => lines,
      now: () => clock,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    expect(channel.sent).toHaveLength(1);

    // First resync is accepted.
    channel.receive(JSON.stringify({ resync: true }));
    await settle();
    expect(channel.sent).toHaveLength(2);

    // Second resync 1s later is ignored.
    clock += 1_000;
    channel.receive(JSON.stringify({ resync: true }));
    await settle();
    expect(channel.sent).toHaveLength(2);

    // After the 5s cooldown expires, resync is accepted again.
    clock += 5_000;
    channel.receive(JSON.stringify({ resync: true }));
    await settle();
    expect(channel.sent).toHaveLength(3);
    broadcast.stop();
  });

  it("sends incremental patches as new lines arrive and supports fromId resync", async () => {
    let lines: CaptionLine[] = [{ id: 0, text: "Hello", isFinal: false }];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => lines,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    const firstFrame = JSON.parse(channel.sent[0]!);
    expect(firstFrame).toEqual({
      lines: [{ id: 0, text: "Hello", isFinal: false }],
      sessionId: expect.any(String),
    });
    const sessionId = firstFrame.sessionId;

    lines = [
      { id: 0, text: "Hello world.", isFinal: true },
      { id: 1, text: "Second line.", isFinal: true },
    ];
    await settle();
    expect(JSON.parse(channel.sent[1]!)).toEqual({
      patch: [
        { id: 0, text: "Hello world.", isFinal: true },
        { id: 1, text: "Second line.", isFinal: true },
      ],
      lines,
      sessionId,
    });

    // Phone wakes up and asks for a resync from line 1 onward.
    channel.receive(JSON.stringify({ resync: true, fromId: 1 }));
    await settle();
    expect(JSON.parse(channel.sent[2]!)).toEqual({
      patch: [{ id: 1, text: "Second line.", isFinal: true }],
      lines,
      sessionId,
    });
    broadcast.stop();
  });

  it("chunks large history for a late joiner so no RTCDataChannel frame exceeds the limit", async () => {
    const lines: CaptionLine[] = Array.from({ length: 260 }, (_, id) => ({
      id,
      text: `This is sentence number ${id} of a long sermon transcript that keeps going.`,
      isFinal: true,
    }));
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => lines,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    expect(channel.sent.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const frame of channel.sent) {
      expect(enc.encode(frame).byteLength).toBeLessThanOrEqual(12_000);
    }
    broadcast.stop();
  });

  it("passes on a listener's \"can't hear\", answers it, and lets it go stale", async () => {
    let now = 1_000_000;
    const reports: string[] = [];
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "ru")]],
      languages: [{ code: "ru", name: "Russian" }],
      feeds: [feed("ru")],
      onCantHear: (language) => reports.push(language),
      now: () => now,
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    const before = channel.sent.length;

    channel.receive(JSON.stringify({ cantHear: true }));
    expect(reports).toEqual(["ru"]);
    expect(broadcast.cantHear(now)).toEqual(new Map([["ru", 1]]));
    // The phone says "told" only on this answer.
    expect(JSON.parse(channel.sent[before]!)).toEqual({ toldDesk: true });

    // An impatient thumb is answered every time and reported once.
    now += 5_000;
    channel.receive(JSON.stringify({ cantHear: true }));
    expect(reports).toEqual(["ru"]);
    expect(channel.sent).toHaveLength(before + 2);

    // A report is a reading of a moment: it falls off on its own.
    expect(broadcast.cantHear(now + CANT_HEAR_WINDOW_MS + 1)).toEqual(new Map());
    broadcast.stop();
  });

  it("ignores anything else a listener sends up the channel", async () => {
    const { broadcast, peers, errors } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => [{ id: 0, text: "hello", isFinal: true }],
    });
    broadcast.start();
    await settle();
    const channel = peers[0]!.openCaptions();
    await settle();
    const sentBefore = channel.sent.length;
    // A listener cannot be trusted to send well-formed anything.
    channel.receive("{not json");
    channel.receive(JSON.stringify({ resync: "yes please" }));
    channel.receive(JSON.stringify({ somethingElse: true }));
    await settle();
    expect(channel.sent).toHaveLength(sentBefore);
    expect(errors).toEqual([]);
    expect(broadcast.listenerCount).toBe(1);
    broadcast.stop();
  });

  it("ignores a data channel that isn't the caption one", async () => {
    const { broadcast, peers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => [{ id: 0, text: "hello", isFinal: true }],
    });
    broadcast.start();
    await settle();
    const other = peers[0]!.openCaptions("something-else");
    await settle();
    expect(other.sent).toEqual([]);
    broadcast.stop();
  });

  // Strictly additive, again: the caption pane is the last thing that should be
  // able to interrupt a service, or cost another listener their words.
  it("keeps serving everyone when one phone's channel dies mid-send", async () => {
    const { broadcast, peers, errors } = harness({
      offers: [[offer("aaaaaaaa", "en"), offer("bbbbbbbb", "en")]],
      captions: () => [{ id: 0, text: "hello", isFinal: true }],
    });
    broadcast.start();
    await settle();
    const dead = peers[0]!.openCaptions();
    dead.throwOnSend = true;
    const alive = peers[1]!.openCaptions();
    await settle();
    expect(alive.sent.join()).toContain("hello");
    expect(errors).toEqual([]);
    expect(broadcast.listenerCount).toBe(2);
    broadcast.stop();
  });

  it("leaves an audio-only listener alone", async () => {
    const { broadcast, answers } = harness({
      offers: [[offer("aaaaaaaa", "en")]],
      captions: () => [{ id: 0, text: "hello", isFinal: true }],
    });
    broadcast.start();
    // Never opens a caption channel, like an older phone.
    await settle();
    expect(answers).toHaveLength(1);
    expect(broadcast.listenerCount).toBe(1);
    broadcast.stop();
  });

  it("stops polling once stopped", async () => {
    const { broadcast, signal } = harness();
    broadcast.start();
    await settle();
    broadcast.stop();
    const callsAtStop = signal.pullOffers.mock.calls.length;
    await settle();
    expect(signal.pullOffers.mock.calls.length).toBe(callsAtStop);
  });
});

/// On a permanent code the room code is on a sign by the door, so what makes
/// the room THIS console's is a secret it minted and holds (api/signal.ts).
/// These pin the console's half: claim first, present it everywhere, keep it
/// across a restart, and stand down — loudly — when the code is somebody else's.
describe("room claims", () => {
  it("claims the room before the first poll, with a secret the server accepts", async () => {
    const { broadcast, signal } = harness();
    const room = broadcast.start();
    await settle();

    expect(signal.claimRoom).toHaveBeenCalledOnce();
    const [claimedRoom, host] = signal.claimRoom.mock.calls[0]!;
    expect(claimedRoom).toBe(room);
    expect(host).toMatch(/^[0-9a-f]{32}$/);
    // The claim landed before anything else was asked of the room.
    expect(signal.claimRoom.mock.invocationCallOrder[0]!).toBeLessThan(
      signal.pullOffers.mock.invocationCallOrder[0]!,
    );
    broadcast.stop();
  });

  it("presents the same secret on every console-side call", async () => {
    const { broadcast, signal, answers } = harness({ offers: [[offer("aaaaaaaa")]] });
    broadcast.start();
    await settle();

    const host = signal.claimRoom.mock.calls[0]![1];
    for (const call of signal.pullOffers.mock.calls) expect(call[1]).toBe(host);
    for (const call of signal.publishFeeds.mock.calls) expect(call[2]).toBe(host);
    expect(answers[0]?.host).toBe(host);
    broadcast.stop();
  });

  // A console that crashes mid-service and is reopened must take its own room
  // straight back, not be told its printed code is held by "another console"
  // for the minutes until the old claim lapses.
  it("keeps the secret per room code, so a restarted console re-claims its own room", async () => {
    const storage = fakeStorage();
    const first = harness({ storage });
    first.broadcast.start("J4K7PQ");
    await settle();
    const host = first.signal.claimRoom.mock.calls[0]![1];
    expect(storage.map.get("clt.roomHost.J4K7PQ")).toBe(host);
    first.broadcast.stop();

    const second = harness({ storage });
    second.broadcast.start("J4K7PQ");
    await settle();
    expect(second.signal.claimRoom.mock.calls[0]![1]).toBe(host);
    second.broadcast.stop();

    // A different code is a different room, with a secret of its own.
    const other = harness({ storage });
    other.broadcast.start("ABCDEF");
    await settle();
    expect(other.signal.claimRoom.mock.calls[0]![1]).not.toBe(host);
    other.broadcast.stop();
  });

  it("mints a fresh secret when storage holds something that is not one", async () => {
    const storage = fakeStorage();
    storage.setItem("clt.roomHost.J4K7PQ", "edited in devtools");
    const { broadcast, signal } = harness({ storage });
    broadcast.start("J4K7PQ");
    await settle();
    expect(signal.claimRoom.mock.calls[0]![1]).toMatch(/^[0-9a-f]{32}$/);
    broadcast.stop();
  });

  // The operator can act on exactly one signalling refusal besides a missing
  // store: their permanent code is somebody else's. It is said in words they
  // can act on, and the room is not opened — polling a room this console does
  // not hold would print a refusal a second for the rest of the service.
  it("says so and stands down when another console holds the code", async () => {
    const { broadcast, signal, errors } = harness({
      claim: async () => {
        throw new SignalError("taken", "room_taken");
      },
    });
    broadcast.start("J4K7PQ");
    await settle();

    expect(broadcast.room).toBeNull();
    expect(errors.join(" ")).toContain("J4K7PQ");
    expect(errors.join(" ")).toContain("another console");
    expect(signal.pullOffers).not.toHaveBeenCalled();
    expect(signal.publishFeeds).not.toHaveBeenCalled();
  });

  // The code is another organization's for good, so "wait a few minutes" would
  // be the wrong advice: the operator is told to choose another and reprint.
  it("says the code belongs to another organization, at the claim and mid-service", async () => {
    const atClaim = harness({
      claim: async () => {
        throw new SignalError("bound", "room_bound");
      },
    });
    atClaim.broadcast.start("J4K7PQ");
    await settle();
    expect(atClaim.broadcast.room).toBeNull();
    expect(atClaim.errors.join(" ")).toContain("J4K7PQ belongs to another organization");
    expect(atClaim.errors.join(" ")).toContain(CONTACT_EMAIL);
    expect(atClaim.signal.pullOffers).not.toHaveBeenCalled();

    // Mid-service with nobody listening: the room is given up.
    const later = harness();
    later.signal.pullOffers.mockRejectedValue(new SignalError("bound", "room_bound"));
    later.broadcast.start("J4K7PQ");
    await settle();
    expect(later.broadcast.room).toBeNull();
    expect(later.errors.join(" ")).toContain("belongs to another organization");
  });

  // Like a plan that ends mid-event: phones already listening are connected
  // directly, and a refusal from the server is no reason to cut them off.
  it("keeps listening phones when the code is refused mid-service, and says so once", async () => {
    const { broadcast, errors, peers, signal } = harness({ offers: [[offer("aaaaaaaa"), offer("bbbbbbbb")]] });
    broadcast.start("J4K7PQ");
    await settle();
    expect(broadcast.listenerCount).toBe(2);
    signal.pullOffers.mockRejectedValue(new SignalError("bound", "room_bound"));
    await settle();
    expect(broadcast.room).toBe("J4K7PQ");
    expect(broadcast.listenerCount).toBe(2);
    expect(peers.some((p) => p.closed)).toBe(false);
    expect(errors.filter((e) => e.includes("belongs to another organization"))).toHaveLength(1);
    expect(errors.join(" ")).toContain("stay connected");
    broadcast.stop();
  });

  // The server only binds a code to the console that holds its room, so the
  // claim comes first.
  it("records a permanent code as the organization's once the room is claimed, and never a random one", async () => {
    const order: string[] = [];
    const bindCode = vi.fn(async (room: string, _host: string) => {
      order.push(`bind ${room}`);
      return "bound";
    });
    const fixed = harness({ bindCode, claim: async () => void order.push("claim") });
    fixed.broadcast.start("J4K7PQ");
    await settle();
    expect(order).toEqual(["claim", "bind J4K7PQ"]);
    // With the very secret the room was claimed with.
    expect(bindCode.mock.calls[0]![1]).toBe(fixed.signal.claimRoom.mock.calls[0]![1]);
    fixed.broadcast.stop();

    bindCode.mockClear();
    const random = harness({ bindCode });
    random.broadcast.start();
    await settle();
    expect(bindCode).not.toHaveBeenCalled();
    expect(random.signal.claimRoom).toHaveBeenCalledOnce();
    random.broadcast.stop();
  });

  it("does not record a code whose room it was refused", async () => {
    const bindCode = vi.fn(async () => "bound");
    const { broadcast } = harness({
      bindCode,
      claim: async () => {
        throw new SignalError("taken", "room_taken");
      },
    });
    broadcast.start("J4K7PQ");
    await settle();
    expect(bindCode).not.toHaveBeenCalled();
  });

  // Recording the code is a courtesy to next week. Never answering, failing
  // or throwing must not keep the room from serving phones today.
  it("opens the room and pulls offers whatever recording the code does", async () => {
    for (const bindCode of [
      () => new Promise<never>(() => undefined),
      async () => {
        throw new Error("offline");
      },
      () => {
        throw new Error("thrown at once");
      },
    ]) {
      const { broadcast, signal, errors } = harness({ bindCode });
      broadcast.start("J4K7PQ");
      await settle();
      expect(broadcast.room).toBe("J4K7PQ");
      expect(signal.pullOffers).toHaveBeenCalled();
      expect(errors).toEqual([]);
      broadcast.stop();
    }
  });

  // A server from before claims existed answers bad_action, and a store blip
  // is a store blip. Neither may stop a room from opening: the listener path
  // must never be what silences a service for a reason nobody can see. The
  // operator IS told, once — the poll claims the room itself on the server, so
  // the line is a note about a gap of one tick, not a fault to act on.
  it("opens the room unclaimed, and says so once, when the claim fails for any other reason", async () => {
    const { broadcast, signal, errors } = harness({
      offers: [[offer("aaaaaaaa")]],
      claim: async () => {
        throw new SignalError("old server", "bad_action");
      },
    });
    const room = broadcast.start();
    await settle();

    expect(broadcast.room).not.toBeNull();
    expect(signal.pullOffers).toHaveBeenCalled();
    expect(broadcast.listenerCount).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`could not claim room ${room}`);
    expect(errors[0]).toContain("unclaimed");
    broadcast.stop();
  });

  // The office laptop rehearsed on the permanent code and stopped; the booth
  // laptop — a different browser, holding a different secret — goes live
  // minutes later. It must not be told the church's own code is somebody
  // else's for the three minutes the old claim would otherwise have lasted.
  it("releases its claim on stop, under the secret that made it", async () => {
    const { broadcast, signal } = harness();
    broadcast.start("J4K7PQ");
    await settle();
    const host = signal.claimRoom.mock.calls[0]![1];
    expect(signal.releaseRoom).not.toHaveBeenCalled();

    broadcast.stop();

    expect(signal.releaseRoom).toHaveBeenCalledOnce();
    expect(signal.releaseRoom).toHaveBeenCalledWith("J4K7PQ", host);
  });

  // stop() is called from error paths and must never throw; a release the
  // store refuses just leaves the claim to lapse on its own, as it always did.
  it("survives a release that fails, without a word to the operator", async () => {
    const { broadcast, errors } = harness({ releaseFails: true });
    broadcast.start("J4K7PQ");
    await settle();
    expect(() => broadcast.stop()).not.toThrow();
    await settle();
    expect(broadcast.room).toBeNull();
    expect(errors).toEqual([]);
  });

  // A random code is never reopened, so a secret kept for it would be one more
  // localStorage entry per service, forever.
  it("remembers the secret only for a permanent code", async () => {
    const storage = fakeStorage();
    const random = harness({ storage });
    random.broadcast.start();
    await settle();
    expect(storage.map.size).toBe(0);
    random.broadcast.stop();

    const fixed = harness({ storage });
    fixed.broadcast.start("J4K7PQ");
    await settle();
    expect([...storage.map.keys()]).toEqual(["clt.roomHost.J4K7PQ"]);
    fixed.broadcast.stop();
  });

  // Mid-service: the console lost its network for longer than the claim's
  // TTL and another console took the code meanwhile. The server refuses every
  // poll from here on, so the room is somebody else's and this console stops.
  it("stands down when the server stops recognizing it as the holder", async () => {
    const { broadcast, signal, errors } = harness();
    signal.pullOffers.mockRejectedValue(new SignalError("nope", "not_host"));
    broadcast.start("J4K7PQ");
    await settle();

    expect(broadcast.room).toBeNull();
    expect(errors.join(" ")).toContain("another console");
  });
});
