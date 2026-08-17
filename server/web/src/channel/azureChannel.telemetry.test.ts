// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { AzureChannel } from "./azureChannel";

/// The Live screen answers "is audio actually reaching the room?" from these
/// two counters. A silent service on 2026-07-26 took a deployment and a live
/// Azure trace to diagnose precisely because nothing on screen carried this.
const wav = () => {
  const out = new Uint8Array(44);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  return out.buffer;
};

const make = () =>
  new AzureChannel({
    targetLanguage: "en",
    sourceLanguage: "et-EE",
    voice: "en-US-JennyNeural",
    token: () => "t",
    inputDeviceId: null,
    inputChannel: null,
    inputChannelCount: 1,
    outputDeviceId: null,
    audioElement: document.createElement("audio"),
  });

type Innards = { flush(u: ArrayBuffer | null): void };

describe("AzureChannel output telemetry", () => {
  it("starts with nothing spoken", () => {
    const channel = make();
    expect(channel.utterancesSpoken).toBe(0);
    expect(channel.lastUtteranceAtMs).toBeNull();
  });

  it("counts each spoken utterance and stamps the most recent", () => {
    const channel = make();
    const inner = channel as unknown as Innards;
    inner.flush(wav());
    inner.flush(wav());
    expect(channel.utterancesSpoken).toBe(2);
    expect(channel.lastUtteranceAtMs).toBeGreaterThan(0);
  });

  it("does not count a flush with nothing to say", () => {
    const channel = make();
    (channel as unknown as Innards).flush(null);
    expect(channel.utterancesSpoken).toBe(0);
    expect(channel.lastUtteranceAtMs).toBeNull();
  });

  it("resets on stop so a new service starts from zero", () => {
    const channel = make();
    (channel as unknown as Innards).flush(wav());
    channel.stop();
    expect(channel.utterancesSpoken).toBe(0);
    expect(channel.lastUtteranceAtMs).toBeNull();
  });
});
