import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTION_CHANNEL, ListenerBroadcast, MAX_LISTENERS, type ListenerFeed } from "./listenerBroadcast";
import { SignalError, type PendingOffer, type RoomFeed } from "../lib/signaling";
import type { CaptionLine } from "../lib/captionBuffer";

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
  } = {},
) {
  const peers: FakePeer[] = [];
  const errors: string[] = [];
  const answers: { peer: string; sdp: string }[] = [];
  const published: RoomFeed[][] = [];
  const offerQueue = [...(options.offers ?? [])];
  const signal = {
    pullOffers: vi.fn(async () => offerQueue.shift() ?? []),
    sendAnswer: vi.fn(async (_room: string, peer: string, sdp: string) => {
      answers.push({ peer, sdp });
    }),
    publishFeeds: vi.fn(async (_room: string, feeds: RoomFeed[]) => {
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

    expect(answers).toEqual([{ peer: "aaaaaaaa", sdp: "v=0 answer" }]);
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
    const { broadcast, errors } = harness({ offers: [many] });
    broadcast.start();
    await settle();
    expect(broadcast.listenerCount).toBe(MAX_LISTENERS);
    expect(errors.some((e) => e.includes("listener limit reached"))).toBe(true);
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
    expect(answers).toEqual([{ peer: "aaaaaaaa", sdp: "v=0 answer" }]);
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
    expect(channel.sent.map((s) => JSON.parse(s))).toContainEqual({ lines });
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
    expect(JSON.parse(channel.sent[1]!)).toEqual({ lines });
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
