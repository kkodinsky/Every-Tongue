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
