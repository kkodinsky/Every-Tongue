// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FAREWELL_MS,
  MAX_REMOTES,
  NEGOTIATE_TIMEOUT_MS,
  pollDelayFor,
  POLL_UNPAIRED_MS,
  RemoteControl,
} from "./remoteControl";
import type { RemoteControlDeps } from "./remoteControl";
import { proofFor } from "../lib/remoteAuth";
import {
  REMOTE_CHANNEL,
  REMOTE_PROTOCOL_VERSION,
  SNAPSHOT_HEARTBEAT_MS,
  STALE_MS,
  type ConsoleMessage,
  type RemoteCommand,
} from "../lib/remoteProtocol";
import type { PendingOffer, RoomFeed, SignalClient } from "../lib/signaling";
import { SignalError } from "../lib/signaling";
import { fakeStorage } from "../ui/testing/fakes";

const ROOM = "ABC345";
const KEY = "0123456789abcdef0123456789abcdef";

/// A data channel the test drives: it records what the console sent and lets a
/// test hand it a message as if a device had.
class FakeChannel {
  readyState: RTCDataChannelState = "connecting";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: ConsoleMessage[] = [];
  /// How many messages had been sent when close() was called, or null while
  /// open — so a test can say a refusal went out BEFORE the channel shut.
  closedAfter: number | null = null;
  /// Set to keep close() from reporting closed, as a real channel does while it
  /// drains; finish() then reports it.
  holdClose = false;
  constructor(readonly label = REMOTE_CHANNEL) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as ConsoleMessage);
  }
  close(): void {
    this.closedAfter = this.sent.length;
    this.readyState = "closing";
    if (!this.holdClose) this.finish();
  }
  finish(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }
  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  /// The last message of a given type, which is what assertions actually want.
  last<T extends ConsoleMessage["t"]>(t: T): Extract<ConsoleMessage, { t: T }> | undefined {
    const matching = this.sent.filter((m) => m.t === t);
    return matching[matching.length - 1] as Extract<ConsoleMessage, { t: T }> | undefined;
  }
}

/// The slice of RTCPeerConnection this file uses, with nothing behind it.
/// `iceGatheringState` starts complete so `iceGathered` resolves at once.
class FakePeer {
  iceGatheringState: RTCIceGatheringState = "complete";
  connectionState: RTCPeerConnectionState = "new";
  localDescription: { sdp: string } | null = null;
  ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;
  async setRemoteDescription(): Promise<void> {}
  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: "answer", sdp: "answer-sdp" };
  }
  async setLocalDescription(): Promise<void> {
    this.localDescription = { sdp: "answer-sdp" };
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {
    this.closed = true;
  }
  /// Hand this peer a data channel, as a real one does once negotiated.
  attach(channel: FakeChannel): void {
    this.ondatachannel?.({ channel });
  }
  drive(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

interface Harness {
  control: RemoteControl;
  peers: FakePeer[];
  events: string[];
  errors: string[];
  applied: RemoteCommand[];
  answers: { peer: string; sdp: string; host?: string }[];
  releases: string[];
  /// Offers the next poll will hand back.
  queue: PendingOffer[];
  refuse: string | null;
  claimError: string | null;
  live: boolean;
  now: number;
  stopped: string[];
  /// Whatever the snapshot builder should currently report.
  snapshotState: { transportKind: string };
  level: number | null;
}

function harness(overrides: Partial<RemoteControlDeps> = {}): Harness {
  const h: Harness = {
    control: null as unknown as RemoteControl,
    peers: [],
    events: [],
    errors: [],
    applied: [],
    answers: [],
    releases: [],
    queue: [],
    refuse: null,
    claimError: null,
    live: false,
    now: 1_000_000,
    stopped: [],
    snapshotState: { transportKind: "idle" },
    level: null,
  };

  // Typed against the real client's surface, so a method the client gains or
  // changes fails here at typecheck rather than drifting.
  type Used = Pick<SignalClient, "claimRoom" | "releaseRoom" | "pullOffers" | "sendAnswer">;
  const signal = {
    claimRoom: async () => {
      if (h.claimError) throw new SignalError("no", h.claimError);
    },
    releaseRoom: async (room: string) => void h.releases.push(room),
    pullOffers: async () => {
      if (h.refuse) throw new SignalError("no", h.refuse);
      const offers = h.queue;
      h.queue = [];
      return offers;
    },
    sendAnswer: async (room: string, peer: string, sdp: string, host?: string) =>
      void h.answers.push({ peer, sdp, ...(host ? { host } : {}) }),
  } satisfies Used;

  h.control = new RemoteControl({
    signal: signal as unknown as SignalClient,
    pairing: () => ({ room: ROOM, key: KEY }),
    snapshot: () =>
      ({
        transport: {
          kind: h.snapshotState.transportKind,
          live: h.live,
          elapsedMs: 0,
          error: null,
          holding: false,
        },
        input: { floorDb: null, peakDbfs: null, silenceRisk: null, bleed: null, device: "test" },
        output: { state: "standby", detail: "", volume: 1 },
        feeds: [],
        listeners: { enabled: false, room: null, count: 0, extra: null },
        captions: {},
        log: [],
        startable: [],
      }) as ReturnType<RemoteControlDeps["snapshot"]>,
    level: () => h.level,
    apply: (cmd) => {
      h.applied.push(cmd);
      return null;
    },
    name: () => "St Peter's",
    isLive: () => h.live,
    onEvent: (m) => void h.events.push(m),
    onError: (m) => void h.errors.push(m),
    onChange: () => {},
    onStopped: (why) => void h.stopped.push(why),
    createPeer: () => {
      const peer = new FakePeer();
      h.peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
    now: () => h.now,
    storage: fakeStorage(),
    ...overrides,
  });
  return h;
}

function remoteOffer(peer = "aaaa1111"): PendingOffer {
  return { peer, sdp: "offer-sdp", role: "remote" };
}

/// Take a device all the way through the handshake, and hand back its channel.
async function pair(h: Harness, peer = "aaaa1111"): Promise<FakeChannel> {
  h.queue = [remoteOffer(peer)];
  h.control.start();
  await vi.waitFor(() => expect(h.peers.length).toBeGreaterThan(0));
  const pc = h.peers[h.peers.length - 1]!;
  const channel = new FakeChannel();
  pc.attach(channel);
  channel.open();
  const hello = channel.last("hello");
  expect(hello).toBeDefined();
  const nonce = "f".repeat(32);
  channel.receive({
    t: "auth",
    nonce,
    proof: await proofFor(KEY, "remote", hello!.nonce, nonce),
  });
  await vi.waitFor(() => expect(channel.last("welcome")).toBeDefined());
  return channel;
}

describe("pollDelayFor", () => {
  it("eases off once a device is connected, whatever else is true", () => {
    // A connected device needs nothing from the server; its channel is direct.
    // What keeps this from being minutes is the SECOND device (see below).
    expect(pollDelayFor({ connected: 1, live: true, idleForMs: 0 })).toBe(8000);
    expect(pollDelayFor({ connected: 1, live: false, idleForMs: 10 ** 9 })).toBe(8000);
  });

  it("polls quickly mid-service with nothing connected", () => {
    expect(pollDelayFor({ connected: 0, live: true, idleForMs: 10 ** 9 })).toBe(2000);
  });

  it("backs off on a console left open and unwatched", () => {
    // The arithmetic this file's header claims: a console in a cupboard is one
    // request every twenty seconds, not one every two.
    expect(pollDelayFor({ connected: 0, live: false, idleForMs: 0 })).toBe(5000);
    expect(pollDelayFor({ connected: 0, live: false, idleForMs: 6 * 60_000 })).toBe(20_000);
  });

  // Remote control is always on (2026-12-11), so a console nothing has ever
  // paired with must not cost the deployment a request every few seconds.
  it("polls slowly until a device has ever paired, unless the code is on screen", () => {
    const unpaired = { connected: 0, idleForMs: 0, everPaired: false };
    expect(pollDelayFor({ ...unpaired, live: false })).toBe(POLL_UNPAIRED_MS);
    // Inside the remote page's 20 s answer window, so a device's offer is
    // still answered on its first try.
    expect(POLL_UNPAIRED_MS).toBeLessThan(20_000);
    // A day of it, per open idle console.
    expect((24 * 3600_000) / POLL_UNPAIRED_MS).toBeLessThanOrEqual(6000);
    // Shown in Settings: somebody may be about to scan it.
    expect(pollDelayFor({ ...unpaired, live: false, pairingShown: true })).toBe(5000);
    // Paired before: the old cadence.
    expect(pollDelayFor({ connected: 0, idleForMs: 0, live: false, everPaired: true })).toBe(5000);
  });

  // Mid-service is no time to be slow about a device, paired or not.
  it("polls at the live pace during a session even if nothing has ever paired", () => {
    expect(pollDelayFor({ connected: 0, idleForMs: 0, everPaired: false, live: true })).toBe(2000);
    expect(
      pollDelayFor({ connected: 0, idleForMs: 0, everPaired: false, live: true, pairingShown: true }),
    ).toBe(2000);
  });
});

describe("RemoteControl", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("opens its own room and claims it", async () => {
    const h = harness();
    h.control.start();
    expect(h.control.room).toBe(ROOM);
    h.control.stop();
    // The claim is handed back at once rather than left to its TTL, so the
    // next console to open this code is not told it is somebody else's.
    await vi.waitFor(() => expect(h.releases).toEqual([ROOM]));
  });

  it("ignores an offer that is not a remote's", async () => {
    // This room is only ever published to remotes, so a listener's offer here
    // is a stray or a probe — and must never be handed an audio feed.
    const h = harness();
    h.queue = [{ peer: "bbbb2222", sdp: "sdp" }, { peer: "cccc3333", sdp: "sdp", lang: "en" }];
    h.control.start();
    await vi.waitFor(() => expect(h.answers.length + h.peers.length).toBe(0));
    h.control.stop();
  });

  it("answers a remote's offer, presenting the room secret", async () => {
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.answers).toHaveLength(1));
    expect(h.answers[0]).toMatchObject({ peer: "aaaa1111", sdp: "answer-sdp" });
    expect(h.answers[0]!.host).toMatch(/^[0-9a-f]{32}$/);
    h.control.stop();
  });

  it("challenges as soon as the channel opens, before saying anything else", async () => {
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const channel = new FakeChannel();
    h.peers[0]!.attach(channel);
    channel.open();
    // Exactly one message, and it is the challenge: an unauthenticated device
    // learns nothing about this console, including whether it is live.
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]).toMatchObject({ t: "hello", v: REMOTE_PROTOCOL_VERSION });
    h.control.stop();
  });

  it("ignores a data channel that is not the control channel", async () => {
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const stray = new FakeChannel("captions");
    h.peers[0]!.attach(stray);
    stray.open();
    expect(stray.sent).toHaveLength(0);
    h.control.stop();
  });

  it("welcomes a device that proves it holds the key, with a proof of its own", async () => {
    const h = harness();
    const channel = await pair(h);
    const welcome = channel.last("welcome")!;
    // The mutual half: the device checks this before it renders a single word,
    // because an operator glancing at a tablet cannot tell a fabricated "On
    // air" from a real one.
    expect(welcome.proof).toMatch(/^[0-9a-f]{64}$/);
    expect(welcome.console).toBe("St Peter's");
    expect(h.control.connectedCount).toBe(1);
    expect(h.events.some((e) => e.includes("a device connected"))).toBe(true);
    h.control.stop();
  });

  it("pushes a snapshot the instant it welcomes, not on the next tick", async () => {
    // Half a second of a blank instrument face reads as a device that did not
    // connect.
    const h = harness();
    const channel = await pair(h);
    expect(channel.last("snap")).toBeDefined();
    h.control.stop();
  });

  it("refuses a device whose proof does not check out, and shows it nothing", async () => {
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const channel = new FakeChannel();
    h.peers[0]!.attach(channel);
    channel.open();
    channel.receive({ t: "auth", nonce: "f".repeat(32), proof: "0".repeat(64) });
    await vi.waitFor(() => expect(channel.last("denied")).toBeDefined());
    expect(channel.last("snap")).toBeUndefined();
    expect(h.control.connectedCount).toBe(0);
    await vi.waitFor(() => expect(h.peers[0]!.closed).toBe(true));
    h.control.stop();
  });

  it("does not log a disconnection for a peer that never connected", async () => {
    // On a room somebody is probing, a line per failed handshake would be a
    // great deal of noise in the log the operator actually reads.
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const channel = new FakeChannel();
    h.peers[0]!.attach(channel);
    channel.open();
    channel.receive({ t: "auth", nonce: "f".repeat(32), proof: "0".repeat(64) });
    await vi.waitFor(() => expect(channel.last("denied")).toBeDefined());
    expect(h.events.filter((e) => e.includes("disconnected"))).toHaveLength(0);
    h.control.stop();
  });

  it("refuses a command sent before the handshake, without an ack", async () => {
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const channel = new FakeChannel();
    h.peers[0]!.attach(channel);
    channel.open();
    channel.receive({ t: "cmd", id: 1, cmd: { do: "end" } });
    expect(h.applied).toHaveLength(0);
    expect(channel.last("ack")).toBeUndefined();
    h.control.stop();
  });

  it("applies a command, acks it, and writes it in the operator's log", async () => {
    const h = harness();
    const channel = await pair(h);
    channel.receive({ t: "cmd", id: 4, cmd: { do: "hold", on: true } });
    await vi.waitFor(() => expect(h.applied).toEqual([{ do: "hold", on: true }]));
    expect(channel.last("ack")).toEqual({ t: "ack", id: 4, ok: true });
    // The booth must never wonder why the session was held.
    expect(h.events.some((e) => e === "remote: hold")).toBe(true);
    h.control.stop();
  });

  it("passes a refusal back with its reason, and logs that too", async () => {
    const h = harness({ apply: () => "not live" });
    const channel = await pair(h);
    channel.receive({ t: "cmd", id: 9, cmd: { do: "end" } });
    await vi.waitFor(() => expect(channel.last("ack")).toBeDefined());
    expect(channel.last("ack")).toEqual({ t: "ack", id: 9, ok: false, why: "not live" });
    expect(h.events.some((e) => e.includes("end session refused — not live"))).toBe(true);
    h.control.stop();
  });

  it("contains a command handler that throws", async () => {
    const h = harness({
      apply: () => {
        throw new Error("boom");
      },
    });
    const channel = await pair(h);
    channel.receive({ t: "cmd", id: 1, cmd: { do: "arm" } });
    await vi.waitFor(() => expect(channel.last("ack")).toBeDefined());
    expect(channel.last("ack")!.ok).toBe(false);
    // Still connected: a console bug must not cost the device its surface.
    expect(h.control.connectedCount).toBe(1);
    h.control.stop();
  });

  it("ignores a malformed message rather than dropping the device", async () => {
    const h = harness();
    const channel = await pair(h);
    channel.onmessage?.({ data: "{not json" });
    channel.receive({ t: "cmd", id: 1, cmd: { do: "reboot" } });
    expect(h.applied).toHaveLength(0);
    expect(h.control.connectedCount).toBe(1);
    h.control.stop();
  });

  it("does not resend an unchanged snapshot", async () => {
    // The steady state of a console in standby is byte-identical twice a
    // second, forever.
    const h = harness();
    const channel = await pair(h);
    const before = channel.sent.filter((m) => m.t === "snap").length;
    h.control["pushSnapshots"]();
    h.control["pushSnapshots"]();
    expect(channel.sent.filter((m) => m.t === "snap")).toHaveLength(before);
    h.snapshotState.transportKind = "live";
    h.control["pushSnapshots"]();
    expect(channel.sent.filter((m) => m.t === "snap")).toHaveLength(before + 1);
    h.control.stop();
  });

  it("resends an unchanged snapshot as a heartbeat", async () => {
    // The bug this exists for, found in a browser: with the dedupe and no
    // floor, a console in standby — or one whose tab the browser had throttled,
    // which is the whole situation this feature is for — went silent on the
    // wire, the device could not tell that from a dead link, and it rebuilt its
    // connection every few seconds forever.
    const h = harness();
    const channel = await pair(h);
    const before = channel.sent.filter((m) => m.t === "snap").length;
    h.control["pushSnapshots"]();
    expect(channel.sent.filter((m) => m.t === "snap")).toHaveLength(before);
    h.now += SNAPSHOT_HEARTBEAT_MS;
    h.control["pushSnapshots"]();
    expect(channel.sent.filter((m) => m.t === "snap")).toHaveLength(before + 1);
  });

  it("keeps the heartbeat comfortably inside the device's allowance", () => {
    // The contract between the two ends: a healthy console must not be
    // declared gone.
    expect(SNAPSHOT_HEARTBEAT_MS * 2).toBeLessThanOrEqual(STALE_MS);
  });

  it("sends the level rounded, and only when it moves", async () => {
    const h = harness();
    const channel = await pair(h);
    h.level = -23.44;
    h.control["pushLevels"]();
    h.control["pushLevels"]();
    expect(channel.sent.filter((m) => m.t === "lvl")).toHaveLength(1);
    expect(channel.last("lvl")).toEqual({ t: "lvl", db: -23.4 });
    h.level = -12;
    h.control["pushLevels"]();
    expect(channel.last("lvl")).toEqual({ t: "lvl", db: -12 });
    h.level = null;
    h.control["pushLevels"]();
    h.control["pushLevels"]();
    expect(channel.sent.filter((m) => m.t === "lvl")).toHaveLength(3);
    expect(channel.last("lvl")).toEqual({ t: "lvl", db: -80 });
    h.control.stop();
  });

  it("sends nothing when nothing is being measured", async () => {
    // Null is "no idea", which on a meter is a real and different reading from
    // zero — so it is not sent as one.
    const h = harness();
    const channel = await pair(h);
    h.level = null;
    h.control["pushLevels"]();
    expect(channel.sent.filter((m) => m.t === "lvl")).toHaveLength(0);
    h.control.stop();
  });

  it("keeps looking for a second device while a first is connected", () => {
    // A booth pairing a phone alongside its tablet must not sit through
    // "console not answering": the rate has to stay inside the remote page's
    // own answer window so a device pairs on its FIRST attempt.
    expect(pollDelayFor({ connected: 1, live: true, idleForMs: 0 })).toBeLessThan(20_000);
  });

  it("refuses a device past the cap, loudly", async () => {
    // Offers are handed straight to the console rather than arriving through
    // four polls: what is under test is the cap, not the poll's cadence (which
    // has its own tests above), and a test that waited out four intervals would
    // cost the suite half a minute to assert one number.
    const h = harness();
    h.control.start();
    for (let i = 0; i < MAX_REMOTES; i++) {
      h.control["acceptOffer"](remoteOffer(`dddd000${i}`));
      const pc = h.peers[i]!;
      const channel = new FakeChannel();
      pc.attach(channel);
      channel.open();
      const hello = channel.last("hello")!;
      const nonce = "e".repeat(32);
      channel.receive({
        t: "auth",
        nonce,
        proof: await proofFor(KEY, "remote", hello.nonce, nonce),
      });
      await vi.waitFor(() => expect(h.control.connectedCount).toBe(i + 1));
    }
    h.control["acceptOffer"](remoteOffer("eeee9999"));
    expect(h.errors.some((e) => e.includes("remote limit"))).toBe(true);
    // Refused before a peer connection was built for it at all.
    expect(h.peers).toHaveLength(MAX_REMOTES);
    h.control.stop();
  });

  it("bounds how many unproved peers may negotiate at once", async () => {
    // An authenticated device is one the church paired; an unauthenticated one
    // is anybody who reached the room.
    const h = harness();
    h.queue = [remoteOffer("1111aaaa"), remoteOffer("2222bbbb"), remoteOffer("3333cccc")];
    h.control.start();
    await vi.waitFor(() => expect(h.peers.length).toBe(2));
    expect(h.peers).toHaveLength(2);
    h.control.stop();
  });

  it("stops when another console holds its room, and says how to fix it", async () => {
    const h = harness();
    h.claimError = "room_taken";
    h.control.start();
    await vi.waitFor(() => expect(h.errors.length).toBe(1));
    expect(h.errors[0]).toContain("held by another console");
    expect(h.errors[0]).toContain("Settings");
    expect(h.control.room).toBeNull();
  });

  it("stops when the server starts refusing its polls", async () => {
    const h = harness();
    h.refuse = "not_host";
    h.control.start();
    await vi.waitFor(() => expect(h.control.room).toBeNull());
    expect(h.errors[0]).toContain("held by another console");
  });

  it("stops when the deployment has no signalling store", async () => {
    const h = harness();
    h.refuse = "not_configured";
    h.control.start();
    await vi.waitFor(() => expect(h.control.room).toBeNull());
    expect(h.errors[0]).toContain("signalling store");
  });

  it("keeps polling through a transient signalling failure", async () => {
    const h = harness();
    h.refuse = "store_error";
    h.control.start();
    await vi.waitFor(() => expect(h.refuse).toBe("store_error"));
    // Still open, and no line in the operator's log: a device already
    // connected is unaffected, and one line every two seconds would drown the
    // events that need reading.
    expect(h.control.room).toBe(ROOM);
    expect(h.errors).toHaveLength(0);
    h.control.stop();
  });

  it("drops a device whose connection fails", async () => {
    const h = harness();
    await pair(h);
    h.peers[0]!.drive("failed");
    expect(h.control.connectedCount).toBe(0);
    expect(h.events.some((e) => e.includes("disconnected"))).toBe(true);
    h.control.stop();
  });

  it("closes every peer on stop, from any state", async () => {
    const h = harness();
    await pair(h);
    h.control.stop();
    expect(h.peers[0]!.closed).toBe(true);
    expect(h.control.connectedCount).toBe(0);
    expect(h.control.room).toBeNull();
  });

  it("is safe to stop twice", async () => {
    const h = harness();
    await pair(h);
    h.control.stop();
    expect(() => h.control.stop()).not.toThrow();
  });

  it("re-presents the same room secret after a restart", async () => {
    // A console reopened mid-service takes its own control room straight back,
    // rather than being told its code is held for the minutes until the old
    // claim expires — which is exactly the moment nobody can wait.
    const storage = fakeStorage();
    const first = harness({ storage });
    first.queue = [remoteOffer()];
    first.control.start();
    await vi.waitFor(() => expect(first.answers).toHaveLength(1));
    first.control.stop();

    const second = harness({ storage });
    second.queue = [remoteOffer("9999ffff")];
    second.control.start();
    await vi.waitFor(() => expect(second.answers).toHaveLength(1));
    expect(second.answers[0]!.host).toBe(first.answers[0]!.host);
    second.control.stop();
  });

  it("survives storage it may not touch", async () => {
    const h = harness({ storage: null });
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.answers).toHaveLength(1));
    // A room still opens; it just cannot be re-claimed after a crash.
    expect(h.answers[0]!.host).toMatch(/^[0-9a-f]{32}$/);
    h.control.stop();
  });

  // MARK: - Review fixes (2026-10-26)

  it("unpairing takes an already-connected device off at once, and tells it why", async () => {
    // Rotating the key alone only refuses the NEXT handshake; a device already
    // proved kept full control, End Session included.
    const h = harness();
    const channel = await pair(h);
    expect(h.control.connectedCount).toBe(1);
    h.control.unpairAll();
    expect(h.control.connectedCount).toBe(0);
    expect(channel.last("denied")?.why).toContain("unpaired");
    expect(channel.closedAfter).toBe(channel.sent.length);
    expect(h.peers[0]!.closed).toBe(true);
    expect(h.events.some((e) => e.includes("unpaired at the console"))).toBe(true);
    h.control.stop();
  });

  it("lets a refusal reach the device before the connection is torn down", async () => {
    // RTCPeerConnection.close() straight after send() discarded the "denied",
    // so a device paired on a rotated key retried forever instead of showing
    // the pairing panel. The channel closes first; the connection after it.
    const h = harness();
    h.queue = [remoteOffer()];
    h.control.start();
    await vi.waitFor(() => expect(h.peers).toHaveLength(1));
    const channel = new FakeChannel();
    channel.holdClose = true;
    h.peers[0]!.attach(channel);
    channel.open();
    channel.receive({
      t: "auth",
      nonce: "f".repeat(32),
      proof: "0".repeat(64),
    });
    await vi.waitFor(() => expect(channel.closedAfter).not.toBeNull());
    // The refusal was the last thing sent before the channel began to close…
    expect(channel.sent[channel.closedAfter! - 1]?.t).toBe("denied");
    // …and the connection is still up while the channel drains.
    expect(h.peers[0]!.closed).toBe(false);
    channel.finish();
    expect(h.peers[0]!.closed).toBe(true);
    h.control.stop();
  });

  it("closes the connection anyway if a draining channel never reports closed", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.control.start();
    h.control["acceptOffer"](remoteOffer());
    await vi.advanceTimersByTimeAsync(0);
    const channel = new FakeChannel();
    channel.holdClose = true;
    h.peers[0]!.attach(channel);
    channel.open();
    h.control.unpairAll();
    expect(h.peers[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(FAREWELL_MS);
    expect(h.peers[0]!.closed).toBe(true);
    h.control.stop();
  });

  it("tells its owner when it stopped itself over a taken room", async () => {
    // The store held on to a stopped instance, so every later start was a
    // no-op and Settings waited on a room that was never going to open.
    const h = harness();
    h.claimError = "room_taken";
    h.control.start();
    await vi.waitFor(() => expect(h.stopped).toEqual(["room_taken"]));
  });

  it("tells its owner when the deployment cannot signal", async () => {
    const h = harness();
    h.refuse = "not_configured";
    h.control.start();
    await vi.waitFor(() => expect(h.stopped).toEqual(["not_configured"]));
  });

  it("frees a negotiating slot whose channel never opens", async () => {
    // The auth timer only starts when a channel opens. A device that got its
    // answer and left wifi held a slot until the browser gave up on ICE.
    vi.useFakeTimers();
    const h = harness();
    h.control.start();
    h.control["acceptOffer"](remoteOffer());
    await vi.advanceTimersByTimeAsync(NEGOTIATE_TIMEOUT_MS);
    expect(h.peers[0]!.closed).toBe(true);
    h.control.stop();
  });

  it("keeps an offer that arrived while every slot was taken, for the next poll", async () => {
    // The pull consumes offers; one turned away at the cap was lost for good.
    const h = harness();
    h.control.start();
    h.control["acceptOffer"](remoteOffer("1111aaaa"));
    h.control["acceptOffer"](remoteOffer("2222bbbb"));
    h.control["acceptOffer"](remoteOffer("3333cccc"));
    expect(h.peers).toHaveLength(2);
    h.peers[0]!.drive("failed");
    // The deferred offer is answered on the next poll without being re-sent.
    await vi.waitFor(() => expect(h.peers).toHaveLength(3), { timeout: 7000 });
    h.control.stop();
  });

  it("builds one snapshot per tick, however many devices are watching", async () => {
    let builds = 0;
    const h = harness();
    const original = h.control["deps"].snapshot;
    h.control["deps"].snapshot = () => {
      builds++;
      return original();
    };
    await pair(h, "aaaa0001");
    h.control["acceptOffer"](remoteOffer("aaaa0002"));
    const pc = h.peers[h.peers.length - 1]!;
    const second = new FakeChannel();
    pc.attach(second);
    second.open();
    const nonce = "d".repeat(32);
    second.receive({
      t: "auth",
      nonce,
      proof: await proofFor(KEY, "remote", second.last("hello")!.nonce, nonce),
    });
    await vi.waitFor(() => expect(h.control.connectedCount).toBe(2));
    builds = 0;
    h.control["pushSnapshots"]();
    expect(builds).toBe(1);
    h.control.stop();
  });
  it("answers no deferred offer once its device has stopped waiting for it", async () => {
    // Codex review: a deferred offer skipped the age check when a slot freed,
    // and an abandoned attempt then held that slot for another 30 s.
    const h = harness();
    h.control.start();
    const stale = { ...remoteOffer("4444dddd"), heldSinceMs: h.now - 25_000 };
    h.control["acceptOffer"](stale);
    expect(h.peers).toHaveLength(0);
    h.control.stop();
  });

  it("says nothing to its owner about a request that outlived a stop", async () => {
    // Codex review: a claim in flight across stop() reported "room_taken" for
    // an instance the store had already replaced, orphaning the new one.
    let refuse: (e: unknown) => void = () => {};
    const h = harness({
      signal: {
        claimRoom: () => new Promise<void>((_, reject) => (refuse = reject)),
        releaseRoom: async () => {},
        pullOffers: async () => [],
        sendAnswer: async () => {},
      } as unknown as SignalClient,
    });
    h.control.start();
    h.control.stop();
    refuse(new SignalError("no", "room_taken"));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.stopped).toEqual([]);
    expect(h.errors).toEqual([]);
  });
});
