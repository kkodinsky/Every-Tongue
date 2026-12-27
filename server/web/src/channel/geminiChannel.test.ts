import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiChannel, RESTART_STUCK_MS } from "./geminiChannel";
import { MAX_RECONNECT_ATTEMPTS, STALLED_RETRY_MS } from "../lib/geminiLive";

/// A microphone that works, and a socket the test decides the fate of. With
/// these a start() gets as far as the capture graph, which this environment
/// has no AudioContext for — far enough to see what was bought and when.
class FakeSocket {
  static mode: "error" | "open" = "error";
  static made: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  binaryType = "";
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeSocket.made.push(this);
    queueMicrotask(() => (FakeSocket.mode === "open" ? this.onopen?.() : this.onerror?.()));
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}

function stubDesk(mic: () => Promise<unknown> = async () => ({ getTracks: () => [], getAudioTracks: () => [] })): void {
  FakeSocket.mode = "error";
  FakeSocket.made = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn(mic), enumerateDevices: async () => [] },
  });
}

/// The drop/give-up path only, driven through the private handleDrop: the rest
/// of the channel needs a microphone, two AudioContexts and a socket, none of
/// which this path touches once the ladder is spent.
type Internals = {
  onSocketMessage(data: string): void;
  handleDrop(message: string, code?: number): void;
  reconnectAttempt: number;
  _state: { kind: string };
};

function channel(): { ch: GeminiChannel; inner: Internals; start: ReturnType<typeof vi.fn> } {
  const ch = new GeminiChannel({
    targetLanguage: "ru",
    apiKey: () => "AIzaTest",
    inputDeviceId: null,
    inputChannel: null,
    inputChannelCount: 1,
    outputDeviceId: null,
  });
  const start = vi.fn(async () => {});
  (ch as unknown as { start: () => Promise<void> }).start = start;
  const inner = ch as unknown as Internals;
  inner._state = { kind: "reconnecting" };
  inner.reconnectAttempt = MAX_RECONNECT_ATTEMPTS;
  return { ch, inner, start };
}

describe("Booth input transcript", () => {
  it("keeps only a bounded speaker phrase, separate from the translated history", () => {
    const { ch, inner } = channel();
    const speak = (text: string) =>
      inner.onSocketMessage(JSON.stringify({ serverContent: { inputTranscription: { text } } }));
    inner._state = { kind: "live" };
    speak("First.");
    speak("One");
    speak(" speaker.");
    expect(ch.speakerLine?.text).toBe("One speaker.");
    speak("word ".repeat(800));
    expect(ch.speakerLine!.text.length).toBeLessThanOrEqual(512);
    expect(ch.captions.lines).toEqual([]);
    expect(ch.captions.history).toEqual([]);
    inner._state = { kind: "holding" };
    speak("Private conversation.");
    expect(ch.speakerLine?.text).not.toContain("Private");
    ch.stop();
    expect(ch.speakerLine).toBeUndefined();
  });
});

describe("GeminiChannel after the reconnect ladder is spent", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubDesk();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("reads failed, says it is still retrying, and retries on its own", async () => {
    const { ch, inner, start } = channel();
    inner.handleDrop("socket closed 1006");

    expect(ch.state.kind).toBe("failed");
    expect(ch.state.kind === "failed" && ch.state.message).toContain("retrying every 30 s");

    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS - 1);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  // Phones took their track off the playback graph once, when they joined.
  // Closing it at give-up left them on an ended track after the feed came back.
  it("keeps the phones' playback graph while failed, so they hear the recovery", async () => {
    const { inner } = channel();
    const tap = { label: "listener tap" };
    const graph = inner as unknown as { listenerTap: unknown; playContext: unknown };
    graph.listenerTap = tap;
    graph.playContext = { close: async () => {} };
    inner.handleDrop("socket closed 1006");
    expect(graph.listenerTap).toBe(tap);
  });

  // A USB interface that blinks during one retry must not end the retries.
  it("keeps retrying when a retry fails locally", async () => {
    const { ch, inner, start } = channel();
    inner.handleDrop("socket closed 1006");
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(1);
    // What start()'s local-failure path does on a stalled feed.
    (inner as unknown as { failStalled(reason: string): void }).failStalled("no microphone");
    expect(ch.state.kind === "failed" && ch.state.message).toContain("no microphone");
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(2);
  });

  // Included time is paid up front and never given back. What the channel
  // must get right is which failures are retried: our server being down is a
  // drop (retry), a deployment that cannot help is said once and left.
  const includedChannel = (includedToken: () => Promise<null>) =>
    new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => null,
      includedToken,
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });

  it("retries when the included-time service cannot be reached", async () => {
    const ch = includedChannel(async () => {
      throw new Error("included time unavailable (503)");
    });
    await ch.start();
    expect(ch.state.kind).toBe("reconnecting");
    ch.stop();
  });

  it("says once, without retrying, when retrying cannot help", async () => {
    const ch = includedChannel(async () => {
      throw Object.assign(new Error("Today's free trials are taken"), { permanent: true });
    });
    await ch.start();
    expect(ch.state.kind === "failed" && ch.state.message).toContain("trials are taken");
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS * 2);
    expect(ch.state.kind).toBe("failed");
  });

  // Signed out is the operator's to fix, and fixable mid-service: the feed
  // reads FAILED and keeps asking, so signing back in brings it back. Said
  // once and left, a feed that had already failed stayed dead after sign-in.
  it("keeps asking while signed out, and comes back for the token once signed in", async () => {
    let signedIn = false;
    const includedToken = vi.fn(async () => {
      if (!signedIn) throw Object.assign(new Error("Signed out — sign in again"), { retryLater: true });
      return null;
    });
    const ch = includedChannel(includedToken as never);
    await ch.start();
    expect(ch.state.kind === "failed" && ch.state.message).toContain("Signed out");
    expect(ch.state.kind === "failed" && ch.state.message).toContain("retrying every 30 s");

    signedIn = true;
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS);
    expect(includedToken).toHaveBeenCalledTimes(2);
    // Asked again with the account back: the answer now is about the balance.
    expect(ch.state.kind === "failed" && ch.state.message).toContain("used up");
    ch.stop();
  });

  it("says the time is used up when there is none left", async () => {
    const ch = includedChannel(async () => null);
    await ch.start();
    expect(ch.state.kind === "failed" && ch.state.message).toContain("used up");
  });

  it("does not retry a feed the operator stopped", async () => {
    const { ch, inner, start } = channel();
    inner.handleDrop("socket closed 1006");
    ch.stop();
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS * 2);
    expect(start).not.toHaveBeenCalled();
    expect(ch.state.kind).toBe("idle");
  });

  it("does not retry once something else has moved the feed on", async () => {
    const { inner, start } = channel();
    inner.handleDrop("socket closed 1006");
    // Go Live (or the retry itself) has the feed connecting again.
    inner._state = { kind: "connecting" };
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS);
    expect(start).not.toHaveBeenCalled();
  });
});
// Every start() used to buy a fresh ten-minute slice of included time, and
// the reconnect ladder never stops — an outage at Google's end spent a whole
// balance in minutes on sessions that never ran.
describe("GeminiChannel on included time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubDesk();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const grant = { token: "auth_tokens/abc", seconds: 600, remaining: 3000 };
  const included = () => {
    const includedToken = vi.fn(async () => grant);
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => null,
      includedToken,
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    return { ch, includedToken };
  };
  const MIN = 60_000;

  /// What lets the console run an empty on-request feed to the end of a
  /// slice it already paid for, and no further.
  it("reports when the slice it bought runs out, and forgets it when stopped", async () => {
    const { ch } = included();
    expect(ch.paidUntilMs).toBeNull();
    const before = Date.now();
    await ch.start();
    await vi.advanceTimersByTimeAsync(1000);

    expect(ch.paidUntilMs).toBeGreaterThanOrEqual(before + 600_000);
    expect(ch.paidUntilMs).toBeLessThanOrEqual(before + 600_000 + 1000);

    ch.stop();
    expect(ch.paidUntilMs).toBeNull();
  });

  /// A reconnect buys a slice. With nobody on the feed that is a slice for
  /// nobody, so an unattended feed that drops ends instead.
  it("ends at a drop, without reconnecting or buying, once told nobody is listening", async () => {
    const drop = async (unattended: boolean) => {
      const { ch, includedToken } = included();
      const inner = ch as unknown as {
        _state: { kind: string };
        handleDrop(message: string, code?: number): void;
      };
      inner._state = { kind: "live" }; // a feed that has been translating
      ch.setUnattended(unattended);
      inner.handleDrop("Gemini socket closed (1006)", 1006);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      const result = { bought: includedToken.mock.calls.length, state: ch.state.kind };
      ch.stop();
      return result;
    };

    // With a listener on it, a drop is retried, and the retry buys.
    expect((await drop(false)).bought).toBeGreaterThan(0);
    // With nobody on it, it ends there.
    expect(await drop(true)).toEqual({ bought: 0, state: "idle" });
  });

  /// Billed by use from then on: nothing is prepaid to run out.
  it("forgets the slice once the feed is on the organization's own key", async () => {
    let key: string | null = null;
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => key,
      includedToken: async () => grant,
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    await ch.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ch.paidUntilMs).not.toBeNull();

    key = "AIza-own";
    await vi.advanceTimersByTimeAsync(30_000); // the retries that follow use the key
    expect(ch.paidUntilMs).toBeNull();
    ch.stop();
  });

  // Google is not answering: every socket fails to open.
  it("reuses a token no socket ever opened with, through the retries that follow", async () => {
    const { ch, includedToken } = included();
    await ch.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeSocket.made.length).toBeGreaterThan(1);
    expect(includedToken).toHaveBeenCalledTimes(1);
    ch.stop();
  });

  it("slows its buying after three slices that never went live, instead of buying on every retry", async () => {
    const { ch, includedToken } = included();
    await ch.start();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    // An hour of outage: main bought on every attempt — well over a hundred
    // slices. Three at once, then one after 30 s, 1 min, 2 min, then every
    // 3 min at most.
    const bought = includedToken.mock.calls.length;
    expect(bought).toBeGreaterThan(3);
    expect(bought).toBeLessThanOrEqual(26);
    ch.stop();
  });

  // Silence is the failure this product exists to prevent: however long the
  // outage has run, the next real attempt is never more than three minutes off.
  it("never waits longer than three minutes to try the service again", async () => {
    const { ch } = included();
    await ch.start();
    await vi.advanceTimersByTimeAsync(40 * MIN);
    const before = FakeSocket.made.length;
    await vi.advanceTimersByTimeAsync(3.6 * MIN);
    expect(FakeSocket.made.length).toBeGreaterThan(before);
    ch.stop();
  });

  it("says it is waiting, without the stalled feed's own retry line on top", async () => {
    const { ch } = included();
    await ch.start();
    // Past the three free slices and the tokens they bought, inside a wait.
    await vi.advanceTimersByTimeAsync(4 * MIN);
    let waiting: string | null = null;
    for (let i = 0; i < 12 && waiting === null; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (ch.state.kind === "failed" && ch.state.message.includes("waiting before spending")) {
        waiting = ch.state.message;
      }
    }
    expect(waiting).not.toBeNull();
    expect(waiting).not.toContain("every 30 s");
    ch.stop();
  });

  it("starts the count again for the next service", async () => {
    const { ch, includedToken } = included();
    await ch.start();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const bought = includedToken.mock.calls.length;
    ch.stop();
    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(bought + 1);
    ch.stop();
  });

  // A token a socket opened with is spent, whatever happened next.
  it("does not reuse a token once a socket has opened with it", async () => {
    const { ch, includedToken } = included();
    FakeSocket.mode = "open";
    await ch.start(); // opens, then fails building the capture graph
    expect(FakeSocket.made[0]?.url).toContain("auth_tokens");
    expect(ch.state.kind).toBe("failed");
    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(2);
    ch.stop();
  });

  // Bought after the microphone, not before: a desk with no input cannot
  // spend included time on a session that could never have started.
  it("buys nothing when the microphone cannot be opened", async () => {
    stubDesk(async () => {
      throw new Error("no microphone");
    });
    const { ch, includedToken } = included();
    await ch.start();
    expect(ch.state.kind).toBe("failed");
    expect(includedToken).not.toHaveBeenCalled();
  });

  // A healthy feed reconnects every ten minutes for hours; each time it goes
  // live the count starts over, so the cap can never trip on a good service.
  it("forgets the unpaid slices once a session goes live", () => {
    const { ch } = included();
    const inner = ch as unknown as { unpaidSlices: number; goLive(): void };
    inner.unpaidSlices = 3;
    inner.goLive();
    expect(inner.unpaidSlices).toBe(0);
    ch.stop();
  });
});

describe("GeminiChannel coming back from a routine drop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubDesk(async () => {
      throw new Error("interface busy");
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const own = () =>
    new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIzaTest",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });

  // The microphone is re-acquired on every reconnect. One that was busy for
  // that moment used to end the feed for the rest of the service.
  it("retries a local failure instead of failing for good", async () => {
    const ch = own();
    (ch as unknown as Internals).reconnectAttempt = 1;
    await ch.start();
    expect(ch.state.kind).toBe("reconnecting");
    ch.stop();
  });

  it("still fails at once on a first Go Live with no microphone", async () => {
    const ch = own();
    await ch.start();
    expect(ch.state.kind).toBe("failed");
  });

  it("says a refused microphone once: asking again gets the same answer", async () => {
    stubDesk(async () => {
      throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    });
    const ch = own();
    (ch as unknown as Internals).reconnectAttempt = 1;
    await ch.start();
    expect(ch.state.kind).toBe("failed");
  });

  it("still says a missing key once, however it got there", async () => {
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => null,
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    (ch as unknown as Internals).reconnectAttempt = 1;
    await ch.start();
    expect(ch.state.kind).toBe("failed");
  });

  // Hold is an intent. Decided from the state, a feed mid-reconnect was
  // skipped by Resume and came back held; asked twice, it flipped back off.
  it("takes hold as an intent while reconnecting", () => {
    const ch = own();
    const inner = ch as unknown as Internals & { holdRequested: boolean };
    inner._state = { kind: "reconnecting" };
    ch.setHold(true);
    ch.setHold(true);
    expect(inner.holdRequested).toBe(true);
    ch.setHold(false);
    expect(inner.holdRequested).toBe(false);
  });

  // A feed that is FAILED and retrying comes back in the state asked for:
  // Resume pressed while it was down must not be lost.
  it("records the intent on a failed feed too", () => {
    const ch = own();
    const inner = ch as unknown as Internals & { holdRequested: boolean };
    inner._state = { kind: "failed" };
    inner.holdRequested = true;
    ch.setHold(false);
    expect(ch.holdWanted).toBe(false);
  });
});

// The channel's own playback path — the one every on-request phone feed uses.
describe("GeminiChannel when its output stops playing", () => {
  const playing = () => {
    const started: number[] = [];
    const context = {
      state: "running",
      currentTime: 0,
      resume: async () => {},
      createBuffer: (_c: number, length: number, rate: number) => ({
        duration: length / rate,
        getChannelData: () => new Float32Array(length),
      }),
      createBufferSource: () => ({
        buffer: null as unknown,
        connect() {},
        start: (at: number) => void started.push(at),
      }),
    };
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIza-own",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    const inner = ch as unknown as {
      playContext: unknown;
      playGain: unknown;
      schedule(samples: Float32Array): void;
    };
    inner.playContext = context;
    inner.playGain = {};
    const chunk = () => inner.schedule(new Float32Array(6000)); // 250 ms at 24 kHz
    return { ch, context, started, chunk };
  };

  it("drops audio while the device is suspended, and resumes on time", () => {
    const { ch, context, started, chunk } = playing();
    chunk();
    expect(started).toHaveLength(1);

    context.state = "suspended";
    for (let i = 0; i < 40; i += 1) chunk(); // ten seconds that never played
    expect(started).toHaveLength(1);
    expect(ch.utterancesSpoken ?? 0).toBeLessThanOrEqual(1); // not counted as spoken

    context.state = "running";
    context.currentTime = 12;
    chunk();
    expect(started).toHaveLength(2);
    expect(started[1]! - context.currentTime).toBeLessThan(1); // at the clock, not behind it
  });
});

// 2026-11-22: Korean stopped mid-service while English carried on, and
// the only restart the console had was End Session, for both.
describe("GeminiChannel restarted by the operator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubDesk();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  type Restartable = Internals & {
    ws: { close(): void } | null;
    startEpoch: number;
    stateSinceMs: number;
    holdRequested: boolean;
    listenerTap: unknown;
    playContext: unknown;
  };

  const live = () => {
    const { ch, inner, start } = channel();
    const r = inner as unknown as Restartable;
    r._state = { kind: "live" };
    r.reconnectAttempt = 0;
    const closed = vi.fn();
    r.ws = { close: closed };
    return { ch, r, start, closed };
  };

  it("hangs up and connects again at once, as a first reconnect", () => {
    const { ch, r, start, closed } = live();
    r.reconnectAttempt = 3;
    const epoch = r.startEpoch;
    ch.restart();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(r.ws).toBeNull();
    expect(r.startEpoch).toBeGreaterThan(epoch); // a start in flight is cancelled
    expect(r.reconnectAttempt).toBe(1); // a first reconnect, not the fourth
    expect(start).toHaveBeenCalledTimes(1);
  });

  // What a reconnect keeps, a restart keeps: phones took their track off the
  // playback graph once, and a hold outlives the socket.
  it("keeps the phones' playback graph and the operator's hold", () => {
    const { ch, r } = live();
    const tap = { label: "listener tap" };
    r.listenerTap = tap;
    r.playContext = { close: async () => {} };
    r.holdRequested = true;
    ch.restart();
    expect(r.listenerTap).toBe(tap);
    expect(ch.holdWanted).toBe(true);
  });

  it("brings a failed feed back now instead of at its next slow retry", () => {
    const { ch, inner, start } = channel();
    inner.handleDrop("socket closed 1006"); // ladder spent: failed, retrying every 30 s
    expect(ch.state.kind).toBe("failed");
    ch.restart();
    expect(start).toHaveBeenCalledTimes(1);
  });

  // Restarting a handshake only makes it later, and on included time each new
  // start can buy another slice.
  it.each(["idle", "connecting", "reconnecting"])("does nothing while %s", (kind) => {
    const { ch, r, start, closed } = live();
    r._state = { kind };
    r.stateSinceMs = Date.now();
    expect(ch.canRestart).toBe(false);
    expect(ch.restart()).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
  });

  // Opening the microphone has no timeout. A feed hung there would sit in
  // "connecting" for good, with the control for a stuck language greyed out.
  it("can be restarted once it has been connecting for too long to be a handshake", async () => {
    const { ch, r, start } = live();
    r._state = { kind: "connecting" };
    r.stateSinceMs = Date.now();
    await vi.advanceTimersByTimeAsync(RESTART_STUCK_MS - 1);
    expect(ch.canRestart).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ch.canRestart).toBe(true);
    expect(ch.restart()).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  // handleDrop does not reconnect a feed no phone is on; a press must not
  // open the billed session that rule exists to prevent.
  it("is not offered on a feed nobody is listening to", () => {
    const { ch, start } = live();
    ch.setUnattended(true);
    expect(ch.canRestart).toBe(false);
    expect(ch.restart()).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  // The real start(), with a microphone that never answers. start() sets
  // `connecting` from `connecting`, which is no change of state: the restarted
  // handshake has to get its own clock, or every further press cancels it and
  // can buy another slice (review, 2026-11-22: three presses, three slices).
  it("gives the handshake it started its own time before offering Restart again", async () => {
    let opens = 0;
    stubDesk(() => {
      opens += 1;
      return new Promise(() => {});
    });
    const ch = new GeminiChannel({
      targetLanguage: "ko",
      apiKey: () => "AIzaTest",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    void ch.start();
    await vi.advanceTimersByTimeAsync(RESTART_STUCK_MS);
    expect(ch.state.kind).toBe("connecting");
    expect(ch.restart()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(ch.canRestart).toBe(false);
    expect(ch.restart()).toBe(false);
    expect(ch.restart()).toBe(false);
    expect(opens).toBe(2); // the first Go Live, and one restart
    await vi.advanceTimersByTimeAsync(RESTART_STUCK_MS);
    expect(ch.canRestart).toBe(true);
    ch.stop();
  });

  // The real start(), not a stub. A reconnect re-acquires the microphone, and
  // an interface busy for that one moment must not end the feed: a routine
  // drop retries it, and a restart the operator pressed has to as well
  // (review, 2026-11-22 — it went to FAILED with no retry).
  it("retries when the microphone is busy for the moment of the restart", async () => {
    let calls = 0;
    stubDesk(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("interface busy"), { name: "NotReadableError" });
      return { getTracks: () => [], getAudioTracks: () => [] };
    });
    const ch = new GeminiChannel({
      targetLanguage: "ko",
      apiKey: () => "AIzaTest",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    (ch as unknown as Restartable)._state = { kind: "live" };
    ch.restart();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBeGreaterThan(1);
    ch.stop();
  });
});

describe("GeminiChannel setup model", () => {
  beforeEach(() => {
    stubDesk(async () => ({ getTracks: () => [], getAudioTracks: () => [] }));
    FakeSocket.mode = "open";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function setupModel(model?: () => string | null): Promise<string> {
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIzaTest",
      ...(model ? { model } : {}),
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
    });
    // Capture needs an AudioContext this environment does not have. The setup
    // message is sent before that graph is built, so the throw is after it.
    await ch.start().catch(() => {});
    ch.stop();
    const sent = FakeSocket.made.at(-1)?.sent[0];
    expect(sent).toBeTruthy();
    return (JSON.parse(sent!) as { setup: { model: string } }).setup.model;
  }

  it("sends Gemini 4 when nothing is selected", async () => {
    expect(await setupModel()).toBe("models/gemini-4-live-translate");
  });

  it("sends an explicit 3.5 choice, and Gemini 4 when the selection is not allowlisted", async () => {
    expect(await setupModel(() => "models/gemini-3.5-live-translate-preview")).toBe(
      "models/gemini-3.5-live-translate-preview",
    );
    expect(await setupModel(() => "models/not-a-live-model")).toBe("models/gemini-4-live-translate");
  });

  it("sends room-language hints inside setup systemInstruction and logs them at goLive", async () => {
    const setupMessage = async (opts: { glossary?: string | null; roomLanguages?: readonly string[] }) => {
      const ch = new GeminiChannel({
        targetLanguage: "ru",
        apiKey: () => "AIzaTest",
        ...opts,
        inputDeviceId: null,
        inputChannel: null,
        inputChannelCount: 1,
        outputDeviceId: null,
      });
      await ch.start().catch(() => {});
      ch.stop();
      const sent = FakeSocket.made.at(-1)?.sent[0];
      expect(sent).toBeTruthy();
      return (JSON.parse(sent!) as {
        setup: { systemInstruction?: { parts: { text: string }[] } };
      }).setup;
    };

    expect((await setupMessage({})).systemInstruction).toBeUndefined();
    expect((await setupMessage({ roomLanguages: ["et", "ru"] })).systemInstruction).toEqual({
      parts: [{ text: "Speakers usually speak Estonian or Russian, though another language may occasionally be spoken." }],
    });
    expect(
      (await setupMessage({ glossary: "'grace' → 'arm'", roomLanguages: ["et"] })).systemInstruction,
    ).toEqual({
      parts: [
        {
          text: "Speakers usually speak Estonian, though another language may occasionally be spoken.\n\n'grace' → 'arm'",
        },
      ],
    });

    const diags: string[] = [];
    const hinted = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIzaTest",
      roomLanguages: ["et", "ru"],
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
      onDiag: (msg) => diags.push(msg),
    });
    (hinted as unknown as { goLive(): void }).goLive();
    expect(diags.at(-1)).toContain("live: hint(et,ru)→ru model=gemini-4-live-translate ");

    const auto = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIzaTest",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
      onDiag: (msg) => diags.push(msg),
    });
    (auto as unknown as { goLive(): void }).goLive();
    expect(diags.at(-1)).toContain("live: auto→ru ");
  });
});

describe("GeminiChannel transcript", () => {
  const rig = (onTranscript: (part: unknown) => void) => {
    const ch = new GeminiChannel({
      targetLanguage: "ru",
      apiKey: () => "AIzaTest",
      model: () => "models/gemini-3.5-live-translate-preview",
      inputDeviceId: null,
      inputChannel: null,
      inputChannelCount: 1,
      outputDeviceId: null,
      onTranscript,
    });
    const inner = ch as unknown as Internals;
    const say = () =>
      inner.onSocketMessage(
        JSON.stringify({
          serverContent: { inputTranscription: { text: "Tere" }, outputTranscription: { text: "Привет" } },
        }),
      );
    return { ch, inner, say };
  };

  it("hands on both sides with the model that wrote them, only while live", () => {
    const parts: unknown[] = [];
    const { inner, say } = rig((part) => parts.push(part));
    inner._state = { kind: "holding" };
    say();
    expect(parts).toEqual([]);
    inner._state = { kind: "live" };
    say();
    const model = "models/gemini-3.5-live-translate-preview";
    expect(parts).toEqual([
      { role: "heard", text: "Tere", model },
      { role: "said", text: "Привет", model },
    ]);
  });

  it("keeps translating when the transcript throws", () => {
    const { ch, inner, say } = rig(() => {
      throw new Error("no");
    });
    inner._state = { kind: "live" };
    expect(say).not.toThrow();
    expect(ch.captions.lines.at(-1)?.text).toBe("Привет");
  });

  it("ends the lines of a connection before the next one's first words", async () => {
    stubDesk(async () => {
      throw new Error("no microphone");
    });
    try {
      const parts: unknown[] = [];
      const { ch } = rig((part) => parts.push(part));
      await ch.start();
      expect(parts).toEqual([null]);
      ch.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
