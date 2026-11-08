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
