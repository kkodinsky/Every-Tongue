import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListenerBroadcast, MAX_LISTENERS, type ListenerFeed } from "./listenerBroadcast";
import { SignalError, type PendingOffer } from "../lib/signaling";

/// Minimal stand-in for RTCPeerConnection — enough to drive the join handshake
/// and to fire connection-state changes on demand.
class FakePeer {
  connectionState: RTCPeerConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  onconnectionstatechange: (() => void) | null = null;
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
}

function feed(language: string): ListenerFeed {
  const track = { kind: "audio" } as MediaStreamTrack;
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  return { language, stream };
}

function harness(options: { feeds?: ListenerFeed[]; offers?: PendingOffer[][] } = {}) {
  const peers: FakePeer[] = [];
  const errors: string[] = [];
  const answers: { peer: string; sdp: string }[] = [];
  const offerQueue = [...(options.offers ?? [])];
  const signal = {
    pullOffers: vi.fn(async () => offerQueue.shift() ?? []),
    sendAnswer: vi.fn(async (_room: string, peer: string, sdp: string) => {
      answers.push({ peer, sdp });
    }),
  };
  const broadcast = new ListenerBroadcast({
    signal: signal as never,
    feeds: async () => options.feeds ?? [feed("en")],
    onChange: () => {},
    onError: (m) => errors.push(m),
    createPeer: () => {
      const peer = new FakePeer();
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
  });
  return { broadcast, peers, errors, answers, signal };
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

  // Some audio in the wrong language is diagnosable; silence is not.
  it("falls back to the first feed for an unknown or absent language", async () => {
    const { broadcast } = harness({
      feeds: [feed("en"), feed("ru")],
      offers: [[offer("aaaaaaaa", "de"), offer("bbbbbbbb")]],
    });
    broadcast.start();
    await settle();
    expect(broadcast.listeners.map((l) => l.language)).toEqual(["en", "en"]);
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
