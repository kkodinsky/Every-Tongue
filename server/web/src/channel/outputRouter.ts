import { createContextForDevice, type SinkAwareContext } from "../lib/outputChannels";
import type { OutputSpec } from "../lib/outputChannels";
import { ClockWatch, dbToGain, faderToGain, HOUSE_TRIM_DB } from "../lib/audioMath";
import { Resampler } from "../lib/resample";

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

/// What a feed's per-channel state is filed under. The output spec alone was
/// the key until two feeds on the same output — both "whole device" — turned
/// out to share one playback cursor, one resampler's filter history and one
/// listener tap: their chunks queued behind each other, the filter carried one
/// language's tail into the other's, and phones on either language heard
/// both. A feed that names itself gets its own everything; the test tone,
/// which has no owner, keeps the bare spec.
const stateKey = (spec: OutputSpec, owner?: string) =>
  owner ? `${owner}|${specKey(spec)}` : specKey(spec);

/// How long one chunk waits for a suspended context to resume before it is
/// dropped. A context that can resume does so within a frame or two.
const RESUME_WAIT_MS = 250;

export class OutputRouter {
  private context: AudioContext | null = null;
  private merger: ChannelMergerNode | null = null;
  private channelCount = 2;
  private volume = 1;
  private readonly gains = new Map<string, GainNode>();
  private readonly queues = new Map<string, Promise<void>>();
  /// Per-channel playback cursor on the AudioContext clock, so consecutive
  /// utterances play back-to-back without depending on `onended`.
  private readonly nextStart = new Map<string, number>();
  /// Per-channel rate conversion for the raw-PCM path, stateful across chunks.
  private readonly resamplers = new Map<string, Resampler>();
  private resumeOnGesture: (() => void) | null = null;
  private diagBudget = 4;
  /// The one report of PCM being dropped for want of a context. Once, not per
  /// chunk — chunks arrive four times a second — but once is not never: a feed
  /// whose every chunk vanished used to leave no line anywhere. close() sets
  /// it too: a queued chunk that lands after End Session is not a fault.
  private droppedReported = false;
  /// Listener-streaming taps, one per output channel. Additive only — a tap is
  /// a second connection off the existing gain node, so nothing about how the
  /// house output is produced changes, and a tap failing cannot silence a feed.
  private readonly taps = new Map<string, MediaStreamAudioDestinationNode>();
  /// Resolves once the context/merger exist. Utterances may be enqueued before
  /// then (a session starts synchronously), so playback awaits this rather than
  /// dropping early audio.
  private ready: Promise<void> = Promise.resolve();

  /// Surfaced so playback failures land in the console + Diagnostics event log
  /// instead of vanishing — silent audio with no error is undebuggable.
  onError: ((message: string) => void) | null = null;
  /// The first few "scheduled …" lines: evidence that audio was placed on the
  /// clock, not faults. Separate from onError so a caller that judges success
  /// by "nothing went wrong" — the test tone — can't read its own beep being
  /// scheduled as a failure, which it did on every real router.
  onDiagnostic: ((message: string) => void) | null = null;

  /// `channelCount` comes from probeOutputChannelCount(); pass 0/1 to keep the
  /// plain stereo path (no merger). Safe to call without awaiting.
  ///
  /// The context is created and resumed SYNCHRONOUSLY: this runs inside the
  /// operator's Go Live click, and Chrome only honours resume() while that
  /// gesture is live. Awaiting first consumes the gesture and leaves the
  /// context suspended — audible as total silence.
  ///
  /// The channel graph is sized afterwards, once the sink is settled, because
  /// the destination's channel count can only be trusted then. Nothing can
  /// reach the merger before that: schedule() awaits `ready` first.
  ///
  /// `specs` is every output assignment this session will actually use. It
  /// decides whether the discrete multi-channel graph is built at all: see
  /// buildGraph for why building it unasked silences a whole-device feed.
  init(deviceId: string | null, channelCount: number, specs: OutputSpec[] = []): Promise<void> {
    let context: SinkAwareContext;
    try {
      context = createContextForDevice(deviceId);
    } catch (e) {
      this.report(`audio output unavailable: ${String(e)}`);
      this.ready = Promise.resolve();
      return this.ready;
    }
    this.context = context;
    void context.resume().catch(() => {});

    // A sink that fails after construction parks the context. Surface it —
    // silence with nothing logged is what made this class of bug so costly.
    context.addEventListener("error", () =>
      this.report("the audio output device failed — check it is still connected"),
    );

    // Chrome can still park the context (autoplay policy, or the tab going to
    // the background). Any later interaction is a valid moment to recover, so
    // resume on the next one rather than leaving the service mute.
    this.resumeOnGesture = () => void context.resume().catch(() => {});
    for (const evt of ["pointerdown", "keydown"]) {
      document.addEventListener(evt, this.resumeOnGesture);
    }

    this.ready = (async () => {
      // Fallback for browsers that ignored the sinkId constructor option.
      if (deviceId && context.sinkId !== deviceId && context.setSinkId) {
        try {
          await context.setSinkId(deviceId);
        } catch (e) {
          // Keep playing on the default output rather than failing the service.
          this.report(`could not select output device, using default: ${String(e)}`);
        }
      }
      if (this.context !== context) return; // closed while we were settling
      this.buildGraph(context, channelCount, specs);
      await context.resume().catch(() => {});
    })();
    return this.ready;
  }

  /// Widening the destination is what makes per-channel assignment possible,
  /// and it is also destructive to anything that has NOT named a channel: a
  /// discrete destination performs no up-mix, so a mono feed connected to it
  /// plainly comes out of channel 1 and nowhere else.
  ///
  /// So it is done only when some feed actually asks for a channel. When every
  /// feed is "whole device" the destination is left exactly as the browser
  /// made it and the feeds connect straight to it — the ordinary routing the
  /// <audio> element used to get. Widening it anyway is what put a whole-device
  /// Gemini feed on Dante channel 1 alone at the 2026-08-13 conference, heard
  /// in the room as no output at all.
  private buildGraph(context: AudioContext, requested: number, specs: OutputSpec[]): void {
    const max = context.destination.maxChannelCount;
    if (!specs.some((s) => s.mode !== "device")) {
      this.channelCount = Math.min(2, max);
      this.merger = null;
      return;
    }
    this.channelCount = Math.max(1, Math.min(requested || max, max));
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

  private report(message: string): void {
    console.warn(`[outputRouter] ${message}`);
    this.onError?.(message);
  }

  /// "running" once audio can actually flow; surfaced in Diagnostics.
  get state(): string {
    return this.context?.state ?? "closed";
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    for (const gain of this.gains.values()) gain.gain.value = faderToGain(this.volume);
  }

  /// Queue one WAV utterance on the given output channel. Since the engines
  /// that spoke in WAV went, this carries only the test tone — the beep travels
  /// the exact path the service does, which is what makes the test worth
  /// running.
  ///
  /// Only the DECODE is serialized per channel; playback is scheduled on the
  /// AudioContext clock. An earlier version awaited each source's `onended`
  /// before starting the next, which DEADLOCKS whenever the context is
  /// suspended: its clock stops, so `onended` never fires, the queue stalls,
  /// and every backed-up utterance floods out at once when it finally resumes
  /// (observed as ~30 s of silence then a burst).
  enqueue(bytes: ArrayBuffer, spec: OutputSpec, owner?: string): void {
    const key = stateKey(spec, owner);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => this.schedule(bytes, spec, key))
      // Report rather than swallow: a decode/routing failure used to present
      // as silence with nothing logged anywhere.
      .catch((e) => this.report(`playback failed on ${key}: ${String(e)}`));
    this.queues.set(key, next);
  }

  private async schedule(bytes: ArrayBuffer, spec: OutputSpec, key: string): Promise<void> {
    await this.ready.catch(() => {});
    const context = this.context;
    if (!context) {
      this.report("no audio context — utterance dropped");
      return;
    }
    if (context.state !== "running") {
      await context.resume().catch(() => {});
      // Re-read after the await; TS narrowed it away in the branch above.
      const state: string = context.state;
      if (state !== "running") {
        this.report(`audio context ${state} — output blocked until the page is clicked`);
      }
    }
    // decodeAudioData detaches the buffer, so hand it a copy — the caller's
    // bytes may be reused by the queue.
    const buffer = await context.decodeAudioData(bytes.slice(0));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gainFor(spec, key));

    // Back-to-back with whatever is already scheduled on this channel, but
    // never in the past: after any gap the cursor is pulled up to "now", so a
    // hiccup can't build a backlog that plays minutes late.
    const now = context.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStart.get(key) ?? 0);
    source.start(startAt);
    this.nextStart.set(key, startAt + buffer.duration);
    source.onended = () => source.disconnect();
    const detail = `${key} +${(startAt - now).toFixed(2)}s dur=${buffer.duration.toFixed(2)}s ${context.state} ch=${this.channelCount}`;
    console.debug(`[outputRouter] ${detail}`);
    // First few land in Diagnostics so a silent service can be traced without
    // devtools; after that console only, to keep the log readable.
    if (this.diagBudget > 0) {
      this.diagBudget -= 1;
      this.onDiagnostic?.(`scheduled ${detail}`);
    }
  }

  /// Queue raw PCM (the Gemini engine's continuous stream) on the given
  /// output channel — same per-channel cursor as enqueue(), minus the decode
  /// step.
  ///
  /// `sampleRate` may differ from the context's (Gemini speaks 24 kHz), and the
  /// difference is CONVERTED HERE rather than left to the graph. An AudioBuffer
  /// does carry its own rate and playback will resample it — by linear
  /// interpolation, per chunk, with no memory across chunk boundaries, which on
  /// a 24 kHz voice feed is audible off the board as a harsh, ticking edge on
  /// the consonants. See lib/resample.ts. Converting to the context's own rate
  /// leaves the graph nothing to do, and makes every buffer an exact number of
  /// output frames so consecutive chunks butt-join on a frame boundary instead
  /// of somewhere inside one.
  ///
  /// Chunks are ~250 ms, so the queue serialization is cheap; the 50 ms slack
  /// after a drained queue matches the Gemini engine's own player, keeping
  /// its cadence identical on both paths.
  ///
  /// Returns whether the chunk was taken. False means there is no audio
  /// context to play it on — init failed, or the router is closed — and the
  /// caller must not count it as spoken: the OUTPUT readout saying "Flowing"
  /// over chunks that went nowhere is the exact lie this console exists to
  /// prevent.
  schedulePcm(samples: Float32Array, sampleRate: number, spec: OutputSpec, owner?: string): boolean {
    if (samples.length === 0) return false;
    if (!this.context) {
      this.reportDropped();
      return false;
    }
    const key = stateKey(spec, owner);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        await this.ready.catch(() => {});
        const context = this.context;
        if (!context) {
          this.reportDropped();
          return;
        }
        if (context.state !== "running") {
          // Asked, but not waited on without limit. A context that is not
          // allowed to start yet (nobody has clicked this window) leaves
          // resume() pending until it is, and every chunk queued behind that
          // await would then be scheduled in one burst the moment it settled —
          // the pile-up this path exists to prevent. A channel already known
          // to be stalled does not wait at all.
          const resumed = context.resume().catch(() => {});
          if (!this.stalledKeys.has(key)) {
            await Promise.race([resumed, new Promise((r) => setTimeout(r, RESUME_WAIT_MS))]);
          }
        }
        // Not playing: nothing scheduled now can be heard on time, and
        // whatever was queued would all play at once when the device returns.
        // Judged on evidence that the clock has stopped (see ClockWatch),
        // never on how long the queue is.
        const state = context.state as string;
        if (
          state === "suspended" ||
          state === "interrupted" ||
          this.clockWatch.stalled(context.currentTime, Date.now())
        ) {
          return this.reportStalled(key);
        }
        this.stalledKeys.delete(key);
        // Per channel, and stateful: the filter carries history across chunks,
        // so the queue's ordering is what keeps a feed's audio continuous.
        const converted = this.resamplerFor(key, sampleRate, context.sampleRate).process(samples);
        // The first chunk of a session is partly consumed filling the filter,
        // and createBuffer rejects a zero length.
        if (converted.length === 0) return;
        const buffer = context.createBuffer(1, converted.length, context.sampleRate);
        buffer.getChannelData(0).set(converted);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.gainFor(spec, key));
        const now = context.currentTime;
        const startAt = Math.max(now + 0.05, this.nextStart.get(key) ?? 0);
        source.start(startAt);
        this.nextStart.set(key, startAt + buffer.duration);
        source.onended = () => source.disconnect();
      })
      .catch((e) => this.report(`pcm playback failed on ${key}: ${String(e)}`));
    this.queues.set(key, next);
    // Not counted as spoken while this channel is known to be dropping: the
    // chunk is still queued above, because that is what notices the device
    // coming back, but "Flowing" over a silent output is the exact lie the
    // readout exists to prevent.
    return !this.stalledKeys.has(key);
  }

  private clockWatch = new ClockWatch();
  /// Channels whose output is not playing right now. One log line per
  /// episode, not one per dropped chunk; and while a channel is in here
  /// schedulePcm answers false, so its feed is not reported as Flowing.
  private stalledKeys = new Set<string>();

  private reportStalled(key: string): void {
    if (this.stalledKeys.has(key)) return;
    this.stalledKeys.add(key);
    this.report(
      `output on ${key} is not playing (audio device ${this.state}) — translated audio is ` +
        "being dropped until it resumes. Click this window if it has not been clicked since " +
        "it loaded, and check the audio interface.",
    );
  }

  private reportDropped(): void {
    if (this.droppedReported) return;
    this.droppedReported = true;
    this.report("no audio context — translated audio is being dropped");
  }

  /// A MediaStream carrying exactly what this channel sends to the house
  /// output, for streaming to listeners' phones. Cached per channel, so many
  /// listeners on one language share a single tap.
  ///
  /// Awaits `ready` before touching the graph: gainFor() falls back to
  /// connecting straight to the destination while the merger is still being
  /// built, which for a mono spec would put the feed on every channel.
  ///
  /// Tapped AFTER the gain, so listeners follow the operator's volume — one
  /// control for the room and the phones rather than two that can disagree.
  async listenerStream(spec: OutputSpec, owner?: string): Promise<MediaStream | null> {
    await this.ready.catch(() => {});
    const context = this.context;
    if (!context) return null;
    const key = stateKey(spec, owner);
    const existing = this.taps.get(key);
    if (existing) return existing.stream;
    const tap = context.createMediaStreamDestination();
    this.gainFor(spec, key).connect(tap);
    this.taps.set(key, tap);
    return tap.stream;
  }

  /// This channel's PCM resampler, built on first use. Rebuilt if the feed's
  /// rate ever changes under it (engines don't switch rates mid-session, but a
  /// resampler quietly filtering for the wrong rate would be inaudible until it
  /// wasn't).
  private resamplerFor(key: string, inputRate: number, outputRate: number): Resampler {
    const existing = this.resamplers.get(key);
    if (existing && existing.inputRate === inputRate && existing.outputRate === outputRate) {
      return existing;
    }
    const resampler = new Resampler(inputRate, outputRate);
    this.resamplers.set(key, resampler);
    return resampler;
  }

  private gainFor(spec: OutputSpec, key: string): GainNode {
    const context = this.context!;
    const existing = this.gains.get(key);
    if (existing) return existing;

    const gain = context.createGain();
    gain.gain.value = faderToGain(this.volume);
    // The house trim sits between the fader and the hardware only; listener
    // taps hang off `gain`, so phones skip it (see HOUSE_TRIM_DB).
    const house = context.createGain();
    house.gain.value = dbToGain(HOUSE_TRIM_DB);
    gain.connect(house);
    const last = this.channelCount - 1;
    if (!this.merger) {
      // Destination untouched, so the browser routes this the ordinary way.
      house.connect(context.destination);
    } else if (spec.mode === "device") {
      // A merger exists because some OTHER feed named a channel, so the
      // destination is discrete and a bare connection would land this on
      // channel 1 alone. "Whole device" means the ordinary first pair.
      house.connect(this.merger, 0, 0);
      house.connect(this.merger, 0, Math.min(1, last));
    } else if (spec.mode === "mono") {
      house.connect(this.merger, 0, Math.min(spec.base, last));
    } else {
      // Stereo pair: engine output is mono, so feed both channels of the pair.
      house.connect(this.merger, 0, Math.min(spec.base, last));
      house.connect(this.merger, 0, Math.min(spec.base + 1, last));
    }
    this.gains.set(key, gain);
    return gain;
  }

  close(): void {
    this.droppedReported = true; // nothing that lands from here on is news
    if (this.resumeOnGesture) {
      for (const evt of ["pointerdown", "keydown"]) {
        document.removeEventListener(evt, this.resumeOnGesture);
      }
      this.resumeOnGesture = null;
    }
    for (const gain of this.gains.values()) gain.disconnect();
    this.gains.clear();
    for (const tap of this.taps.values()) tap.disconnect();
    this.taps.clear();
    this.queues.clear();
    this.nextStart.clear();
    this.resamplers.clear();
    this.merger?.disconnect();
    this.merger = null;
    void this.context?.close().catch(() => {});
    this.context = null;
  }
}
