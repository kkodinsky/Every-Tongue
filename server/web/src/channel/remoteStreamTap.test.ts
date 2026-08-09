// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { RemoteStreamTap } from "./remoteStreamTap";

/// happy-dom has no WebAudio, so the tap takes an injected context. The fakes
/// only track what the tap's contract depends on: which source is connected,
/// the gain value, and context lifecycle.
class FakeSource {
  connectedTo: unknown = null;
  constructor(readonly stream: MediaStream) {}
  connect(node: unknown): void {
    this.connectedTo = node;
  }
  disconnect(): void {
    this.connectedTo = null;
  }
}

const makeFakeContext = () => {
  const gain = {
    gain: { value: 1 },
    connectedTo: null as unknown,
    connect(node: unknown) {
      this.connectedTo = node;
    },
    disconnect() {
      this.connectedTo = null;
    },
  };
  const dest = { stream: { id: "tap-stream" } as unknown as MediaStream };
  const sources: FakeSource[] = [];
  const state = { resumed: 0, closed: false };
  const context = {
    resume() {
      state.resumed += 1;
      return Promise.resolve();
    },
    close() {
      state.closed = true;
      return Promise.resolve();
    },
    createGain: () => gain,
    createMediaStreamDestination: () => dest,
    createMediaStreamSource: (stream: MediaStream) => {
      const source = new FakeSource(stream);
      sources.push(source);
      return source;
    },
  } as unknown as AudioContext;
  return { context, gain, dest, sources, state };
};

const fakeStream = (id: string): MediaStream => ({ id }) as unknown as MediaStream;

describe("RemoteStreamTap", () => {
  it("hands listeners one stable stream, whatever the source does", () => {
    const { context, dest, sources } = makeFakeContext();
    const tap = new RemoteStreamTap(context);
    const before = tap.stream;
    tap.setSource(fakeStream("session-1"));
    tap.setSource(fakeStream("session-2")); // a rotation
    expect(tap.stream).toBe(before);
    expect(tap.stream).toBe(dest.stream);
    expect(sources).toHaveLength(2);
  });

  it("a rotation swaps the graph input: old source disconnected, new one live", () => {
    const { context, gain, sources } = makeFakeContext();
    const tap = new RemoteStreamTap(context);
    tap.setSource(fakeStream("session-1"));
    tap.setSource(fakeStream("session-2"));
    expect(sources[0]?.connectedTo).toBeNull();
    expect(sources[1]?.connectedTo).toBe(gain);
  });

  it("re-announcing the same stream is a no-op", () => {
    const { context, sources } = makeFakeContext();
    const tap = new RemoteStreamTap(context);
    const stream = fakeStream("session-1");
    tap.setSource(stream);
    tap.setSource(stream);
    expect(sources).toHaveLength(1);
  });

  it("volume lands clamped on the tap gain", () => {
    const { context, gain } = makeFakeContext();
    const tap = new RemoteStreamTap(context);
    tap.setVolume(0.5);
    expect(gain.gain.value).toBe(0.5);
    tap.setVolume(7);
    expect(gain.gain.value).toBe(1);
    tap.setVolume(-1);
    expect(gain.gain.value).toBe(0);
  });

  it("close releases the graph and the context", () => {
    const { context, gain, sources, state } = makeFakeContext();
    const tap = new RemoteStreamTap(context);
    tap.setSource(fakeStream("session-1"));
    tap.close();
    expect(sources[0]?.connectedTo).toBeNull();
    expect(gain.connectedTo).toBeNull();
    expect(state.closed).toBe(true);
  });
});
