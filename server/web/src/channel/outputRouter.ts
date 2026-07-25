import type { OutputSpec } from "../lib/outputChannels";

/// Routes each translation channel's audio to specific output channels of one
/// multi-channel device (the church's Dante interface), which `setSinkId` alone
/// cannot do — it selects a device, not a channel within it.
///
/// One AudioContext per device, pointed at it with setSinkId, with all its
/// channels opened and a ChannelMergerNode in front of the destination. Each
/// translation channel gets a persistent gain node wired to its assigned
/// merger input(s), and utterances are queued per channel so two never overlap.
///
/// Deliberately thin: this is the one piece that can only be verified on real
/// multi-channel hardware, so there's no cleverness to go wrong in it.
const specKey = (spec: OutputSpec) => `${spec.mode}:${spec.base}`;

export class OutputRouter {
  private context: AudioContext | null = null;
  private merger: ChannelMergerNode | null = null;
  private channelCount = 2;
  private volume = 1;
  private readonly gains = new Map<string, GainNode>();
  private readonly queues = new Map<string, Promise<void>>();
  /// Resolves once the context/merger exist. Utterances may be enqueued before
  /// then (a session starts synchronously), so playback awaits this rather than
  /// dropping early audio.
  private ready: Promise<void> = Promise.resolve();

  /// `channelCount` comes from probeOutputChannelCount(); pass 0/1 to keep the
  /// plain stereo path (no merger). Safe to call without awaiting.
  init(deviceId: string | null, channelCount: number): Promise<void> {
    this.ready = this.open(deviceId, channelCount);
    return this.ready;
  }

  private async open(deviceId: string | null, channelCount: number): Promise<void> {
    const context = new AudioContext();
    this.context = context;
    if (deviceId && "setSinkId" in context) {
      try {
        await (context as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
      } catch {
        // Fall through to the default output rather than failing the service.
      }
    }
    await context.resume().catch(() => {});

    const max = context.destination.maxChannelCount;
    this.channelCount = Math.max(1, Math.min(channelCount || max, max));
    if (this.channelCount > 2) {
      // Open every channel the device offers, otherwise the extra merger
      // inputs are silently discarded by the default stereo destination.
      context.destination.channelCount = this.channelCount;
      context.destination.channelCountMode = "explicit";
      context.destination.channelInterpretation = "discrete";
    }
    this.merger = context.createChannelMerger(this.channelCount);
    this.merger.connect(context.destination);
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    for (const gain of this.gains.values()) gain.gain.value = this.volume;
  }

  /// Queue one utterance (WAV bytes from Azure) on the given output channel.
  enqueue(bytes: ArrayBuffer, spec: OutputSpec): void {
    const key = specKey(spec);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.playOne(bytes, spec)).catch(() => {});
    this.queues.set(key, next);
  }

  private async playOne(bytes: ArrayBuffer, spec: OutputSpec): Promise<void> {
    await this.ready.catch(() => {});
    const context = this.context;
    if (!context) return;
    // decodeAudioData detaches the buffer, so hand it a copy — the caller's
    // bytes may be reused by the queue.
    const buffer = await context.decodeAudioData(bytes.slice(0));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gainFor(spec));
    await new Promise<void>((resolve) => {
      source.onended = () => resolve();
      source.start();
    });
    source.disconnect();
  }

  private gainFor(spec: OutputSpec): GainNode {
    const context = this.context!;
    const key = specKey(spec);
    const existing = this.gains.get(key);
    if (existing) return existing;

    const gain = context.createGain();
    gain.gain.value = this.volume;
    const last = this.channelCount - 1;
    if (spec.mode === "device" || !this.merger) {
      gain.connect(context.destination);
    } else if (spec.mode === "mono") {
      gain.connect(this.merger, 0, Math.min(spec.base, last));
    } else {
      // Stereo pair: Azure's output is mono, so feed both channels of the pair.
      gain.connect(this.merger, 0, Math.min(spec.base, last));
      gain.connect(this.merger, 0, Math.min(spec.base + 1, last));
    }
    this.gains.set(key, gain);
    return gain;
  }

  close(): void {
    for (const gain of this.gains.values()) gain.disconnect();
    this.gains.clear();
    this.queues.clear();
    this.merger?.disconnect();
    this.merger = null;
    void this.context?.close().catch(() => {});
    this.context = null;
  }
}
