import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiChannel } from "./geminiChannel";
import { MAX_RECONNECT_ATTEMPTS, STALLED_RETRY_MS } from "../lib/geminiLive";

/// The drop/give-up path only, driven through the private handleDrop: the rest
/// of the channel needs a microphone, two AudioContexts and a socket, none of
/// which this path touches once the ladder is spent.
type Internals = {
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

describe("GeminiChannel after the reconnect ladder is spent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
// balance in minutes. In this environment a start gets as far as the
// microphone and fails there, which is enough to count what was bought.
describe("GeminiChannel on included time", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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

  it("reuses a token no socket ever opened with, instead of buying another", async () => {
    const { ch, includedToken } = included();
    await ch.start();
    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(1);
    ch.stop();
  });

  it("buys again once Google would no longer open a session with the old one", async () => {
    const { ch, includedToken } = included();
    await ch.start();
    await vi.advanceTimersByTimeAsync(46_000);
    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(2);
    ch.stop();
  });

  it("stops buying after three slices that never went live, and probes every five minutes", async () => {
    const { ch, includedToken } = included();
    for (let i = 0; i < 3; i++) {
      await ch.start();
      await vi.advanceTimersByTimeAsync(46_000);
    }
    expect(includedToken).toHaveBeenCalledTimes(3);

    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(3);
    expect(ch.state.kind === "failed" && ch.state.message).toContain("not being spent");

    // The slow retry keeps asking, and buys nothing until the probe is due.
    await vi.advanceTimersByTimeAsync(STALLED_RETRY_MS * 2);
    expect(includedToken).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(includedToken).toHaveBeenCalledTimes(4);
    ch.stop();
  });

  it("starts the count again for the next service", async () => {
    const { ch, includedToken } = included();
    for (let i = 0; i < 3; i++) {
      await ch.start();
      await vi.advanceTimersByTimeAsync(46_000);
    }
    ch.stop();
    await ch.start();
    expect(includedToken).toHaveBeenCalledTimes(4);
    ch.stop();
  });
});

describe("GeminiChannel coming back from a routine drop", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
    const inner = ch as unknown as Internals;
    inner.reconnectAttempt = 1;
    await ch.start(); // no microphone here: a local failure
    expect(ch.state.kind).toBe("reconnecting");
    ch.stop();
  });

  it("still fails at once on a first Go Live with no microphone", async () => {
    const ch = own();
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
});
