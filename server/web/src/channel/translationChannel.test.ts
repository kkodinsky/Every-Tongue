import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Core, CoreCallbacks } from "./core";
import type { ClientSecret } from "./clientSecretClient";
import { TranslationChannel } from "./translationChannel";

// Behavioral port-fidelity tests for the TranslationSession.swift port:
// reconnect dedupe against WebRTC's drop cascades, backoff give-up, graceful
// rotation with a pre-fetched secret, and stop-while-connecting teardown.

let holdConnect = false;

class FakeCore implements Core {
  callbacks: CoreCallbacks;
  connectCalls: string[] = [];
  shutDownCount = 0;
  sending: boolean[] = [];
  volumes: number[] = [];
  releaseConnect: (() => void) | null = null;

  constructor(callbacks: CoreCallbacks) {
    this.callbacks = callbacks;
  }

  connect(clientSecret: string): Promise<void> {
    this.connectCalls.push(clientSecret);
    return new Promise((resolve) => {
      if (holdConnect) this.releaseConnect = resolve;
      else resolve();
    });
  }

  setSending(sending: boolean): void {
    this.sending.push(sending);
  }
  setVolume(volume: number): void {
    this.volumes.push(volume);
  }
  shutDown(): void {
    this.shutDownCount += 1;
  }
}

const flush = async () => {
  // Drain microtasks queued by resolved promises inside the channel.
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("TranslationChannel", () => {
  let cores: FakeCore[];
  let secrets: ClientSecret[];
  let fetchCount: number;
  let fetchShouldFail: boolean;
  let channel: TranslationChannel;

  const newChannel = (policy = { softLimitS: 3000, hardLimitS: 3480, quietGapS: 1.5 }) =>
    new TranslationChannel(
      {
        fetchSecret: async () => {
          fetchCount += 1;
          if (fetchShouldFail) throw new Error("mint failed");
          return secrets[Math.min(fetchCount - 1, secrets.length - 1)]!;
        },
        createCore: (callbacks) => {
          const core = new FakeCore(callbacks);
          cores.push(core);
          return core;
        },
      },
      policy,
    );

  beforeEach(() => {
    vi.useFakeTimers();
    cores = [];
    fetchCount = 0;
    fetchShouldFail = false;
    holdConnect = false;
    // Generous expiries: the rotation test advances the clock ~50 min and the
    // pre-fetched secret must still be fresh at connect time.
    secrets = [
      { value: "ek_1", expiresAtMs: Date.now() + 2 * 3_600_000 },
      { value: "ek_2", expiresAtMs: Date.now() + 3 * 3_600_000 },
      { value: "ek_3", expiresAtMs: Date.now() + 4 * 3_600_000 },
    ];
    channel = newChannel();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const goLive = async () => {
    channel.start();
    await flush();
    cores[cores.length - 1]!.callbacks.onConnected();
    await flush();
  };

  it("reaches live through fetch → connect → connected", async () => {
    channel.start();
    expect(channel.state).toEqual({ kind: "fetchingSecret" });
    await flush();
    expect(channel.state).toEqual({ kind: "connecting" });
    expect(cores).toHaveLength(1);
    expect(cores[0]!.connectCalls).toEqual(["ek_1"]);
    cores[0]!.callbacks.onConnected();
    expect(channel.state).toEqual({ kind: "live" });
  });

  it("routes transcript deltas into captions and the caption gap", async () => {
    await goLive();
    const cb = cores[0]!.callbacks;
    cb.onEvent({ kind: "inputTranscriptDelta", delta: "Tere " });
    vi.advanceTimersByTime(400);
    cb.onEvent({ kind: "outputTranscriptDelta", delta: "Hello." });
    expect(channel.captions.lines.map((l) => l.text)).toEqual(["Hello."]);
    expect(channel.captionGapS).toBeCloseTo(0.4, 3);
  });

  it("dedupes WebRTC's drop cascade into a single scheduled reconnect", async () => {
    await goLive();
    const cb = cores[0]!.callbacks;
    cb.onDropped("Connection disconnected");
    cb.onDropped("Connection failed");
    cb.onDropped("Connection closed");
    expect(channel.state).toEqual({ kind: "reconnecting", attempt: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    // Exactly one replacement core, not three.
    expect(cores).toHaveLength(2);
    cores[1]!.callbacks.onConnected();
    expect(channel.state).toEqual({ kind: "live" });
  });

  it("gives up after five failed attempts with a failure message", async () => {
    await goLive();
    fetchShouldFail = true;
    cores[0]!.callbacks.onDropped("Connection failed");
    // Attempt n is scheduled after 1,2,4,8,16 s; each fetch failure re-drops.
    for (const delayS of [1, 2, 4, 8, 16]) {
      await vi.advanceTimersByTimeAsync(delayS * 1_000);
      await flush();
    }
    expect(channel.state.kind).toBe("failed");
    expect(cores).toHaveLength(1);
  });

  it("recovers when a retry succeeds after earlier fetch failures", async () => {
    await goLive();
    fetchShouldFail = true;
    cores[0]!.callbacks.onDropped("Connection failed");
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(channel.state).toEqual({ kind: "reconnecting", attempt: 2 });
    fetchShouldFail = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    cores[cores.length - 1]!.callbacks.onConnected();
    expect(channel.state).toEqual({ kind: "live" });
  });

  it("rotates in a quiet gap after the soft limit, reusing the pre-fetched secret", async () => {
    await goLive();
    expect(fetchCount).toBe(1);
    // Cross the soft limit with no transcript activity → first poll rotates.
    await vi.advanceTimersByTimeAsync(3_001_000);
    await flush();
    expect(channel.state).toEqual({ kind: "live" }); // state never leaves live
    expect(fetchCount).toBe(2); // rotation pre-fetched exactly one secret
    expect(cores[0]!.shutDownCount).toBe(1);
    expect(cores).toHaveLength(2);
    expect(cores[1]!.connectCalls).toEqual(["ek_2"]); // pre-fetched, not re-minted
    cores[1]!.callbacks.onConnected();
    expect(channel.state).toEqual({ kind: "live" });
    expect(channel.isRotating).toBe(false);
  });

  it("holds off rotating while transcripts keep arriving, until the hard limit", async () => {
    await goLive();
    // Keep talking the entire time: transcript activity every second, so no
    // quiet gap ever opens between the soft limit (3000 s) and hard limit.
    for (let s = 0; s < 3479; s++) {
      cores[0]!.callbacks.onEvent({ kind: "outputTranscriptDelta", delta: "x" });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(cores).toHaveLength(1); // still not rotated at 3479 s
    await vi.advanceTimersByTimeAsync(1_000); // crosses the 3480 s hard limit
    await flush();
    expect(cores).toHaveLength(2); // hard limit forces it despite activity
  });

  it("restores hold onto the fresh core after a rotation", async () => {
    await goLive();
    channel.toggleHold();
    expect(channel.state).toEqual({ kind: "holding" });
    await vi.advanceTimersByTimeAsync(3_001_000);
    await flush();
    cores[1]!.callbacks.onConnected();
    expect(channel.state).toEqual({ kind: "holding" });
    expect(cores[1]!.sending).toContain(false);
  });

  it("tears down a core whose connect resolves after stop", async () => {
    holdConnect = true;
    channel.start();
    await flush();
    const core = cores[0]!;
    expect(core.releaseConnect).not.toBeNull(); // connect is in flight
    channel.stop();
    expect(channel.state).toEqual({ kind: "idle" });
    expect(core.shutDownCount).toBe(1); // stop tears down immediately
    core.releaseConnect!(); // now let the in-flight connect finish
    await flush();
    // The late resolution must not resurrect anything.
    expect(channel.state).toEqual({ kind: "idle" });
    expect(cores).toHaveLength(1);
  });

  it("a drop mid-rotation cancels the rotation and reconnects normally", async () => {
    await goLive();
    await vi.advanceTimersByTimeAsync(3_001_000);
    await flush();
    expect(channel.isRotating || cores.length === 2).toBe(true);
    cores[cores.length - 1]!.callbacks.onDropped("Connection failed");
    expect(channel.isRotating).toBe(false);
    expect(channel.state).toEqual({ kind: "reconnecting", attempt: 1 });
  });

  it("stop clears rotation and reconnect timers", async () => {
    await goLive();
    cores[0]!.callbacks.onDropped("Connection failed");
    channel.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(cores).toHaveLength(1); // no zombie reconnect after stop
    expect(channel.state).toEqual({ kind: "idle" });
  });

  it("applies volume to the live core and remembers it for the next one", async () => {
    await goLive();
    channel.setVolume(0.5);
    expect(cores[0]!.volumes).toContain(0.5);
    cores[0]!.callbacks.onDropped("Connection failed");
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    cores[1]!.callbacks.onConnected();
    expect(cores[1]!.volumes).toContain(0.5);
  });
});
