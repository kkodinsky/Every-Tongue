import { CaptionBuffer } from "../lib/captionBuffer";
import { captureConstraintsFor } from "./audioDevices";
import { extractInputChannel, type ExtractedInput } from "./channelExtract";
import { createNoiseGate, type NoiseGate } from "../lib/noiseGate";
import type { OutputSpec } from "../lib/outputChannels";
import type { TranslationState } from "../lib/stateMachine";
import { UtteranceAssembler } from "../lib/utteranceAssembler";
import type { ChannelHandle } from "../ui/store";
import type { OutputRouter } from "./outputRouter";

/// The Azure engine, browser side. Uses Azure's real-time speech translation
/// (continuous recognition) with a fixed neural voice, so it can output
/// Ukrainian / Nordic languages OpenAI can't. Implements ChannelHandle so the
/// store/UI switch engines transparently. The Azure SDK is dynamically
/// imported so it never bloats the OpenAI-only bundle.
///
/// Capture is ours, not the SDK's: `fromMicrophoneInput` takes a whole device,
/// which on a multi-channel interface means every channel mixed together. The
/// church runs a human interpreter on stage whose voice bleeds into the
/// speaker's mic, so the operator must be able to point the recognizer at one
/// isolated channel — the same per-channel selection the OpenAI engine has
/// always honoured, and which this engine used to ignore while the Settings
/// picker still offered it. Capturing ourselves also keeps the input meter
/// alive during an Azure session.
///
/// Translated audio arrives as `synthesizing` chunks; we flush one WAV per
/// finished utterance to the audio element (sunk to the chosen output device).
/// ResultReason values are pinned numerically on purpose. The Speech SDK ships
/// as CommonJS, and depending on the bundler's ESM interop `sdk.ResultReason`
/// can be undefined even when the classes resolve fine — reading a property off
/// it then throws *inside* the SDK's event handler, which silently killed audio
/// playback while captions kept working. Verified against live sessions in both
/// Node and the browser: 6 = TranslatedSpeech, 8 = SynthesizingAudioCompleted.
const REASON_TRANSLATED_SPEECH = 6;
const REASON_SYNTHESIS_COMPLETED = 8;

export interface AzureDeps {
  targetLanguage: string;
  sourceLanguage: string;
  voice: string;
  /// Read at request time, not captured: the console's credential is now a
  /// church session token that supabase-js refreshes about hourly, and Azure
  /// re-fetches its speech token on every session start and reconnect. A
  /// string frozen at construction would go stale mid-service and 401 on a
  /// reconnect — silence, an hour in, with nothing on screen to explain it.
  token: () => string;
  tokenUrl?: string;
  inputDeviceId: string | null;
  /// 0-based channel to isolate, or null for the device's default down-mix.
  inputChannel: number | null;
  /// The device's channel count, so capture can request all channels first.
  inputChannelCount: number;
  outputDeviceId: string | null;
  audioElement: HTMLAudioElement;
  /// Surfaced so the UI can hang the VU meter off the live capture.
  onLocalStream?: (stream: MediaStream) => void;
  /// Reads the CURRENT input gate floor in dBFS (null = off). A getter, not a
  /// value: a snapshot taken at goLive resurrects a stale floor on any later
  /// (re)start while the UI shows the current setting — a silent divergence.
  /// The gate graph is built even when off so the floor can be engaged
  /// mid-service.
  getNoiseFloorDb?: () => number | null;
  /// Surfaces the live gate handle so the store can move the floor while the
  /// session runs.
  onGate?: (gate: NoiseGate) => void;
  /// When present, translated audio is routed through the shared router to a
  /// specific output channel (required for two languages at once). Without it,
  /// playback falls back to the <audio> element on the whole device.
  router?: OutputRouter;
  output?: OutputSpec;
  /// Shown in the UI so the operator can tell the feeds apart.
  label?: string;
  /// Stage-by-stage trace into the Diagnostics event log. The Azure audio chain
  /// has several layers that can each fail silently (SDK interop, synthesis,
  /// assembly, routing, autoplay), and they can't be observed from a dev
  /// machine — so the app reports where it got to.
  onDiag?: (message: string) => void;
}

export class AzureChannel implements ChannelHandle {
  captions = new CaptionBuffer();
  captionGapS: number | null = null;
  lastError: string | null = null;
  /// Output telemetry for the Live screen. Captions prove the recognizer is
  /// working; only these prove translated audio is actually being spoken —
  /// the distinction that made a silent service so expensive to diagnose.
  utterancesSpoken = 0;
  lastUtteranceAtMs: number | null = null;
  readonly isRotating = false;
  targetLanguage: string;
  onChange: (() => void) | null = null;

  private _state: TranslationState = { kind: "idle" };
  private readonly assembler = new UtteranceAssembler();
  /// Bumped by stop(); start() captures it and re-checks after every await.
  /// Every await in start() is a window where the operator can hit Stop, and
  /// a start() that blindly resumes leaves a live billable recognizer and an
  /// open gate context that nothing owns. (Same job as TranslationChannel's
  /// runId.)
  private startEpoch = 0;
  /// Trace budget: enough to see the first utterances through every stage
  /// without flooding a 90-minute service.
  private diagBudget = 8;
  private startedAtMs = 0;
  private volume = 1;
  private recognizer: { stopContinuousRecognitionAsync: (cb?: () => void, err?: (e: unknown) => void) => void; close: () => void } | null = null;
  private rawStream: MediaStream | null = null;
  private extracted: ExtractedInput | null = null;
  private gate: NoiseGate | null = null;
  private readonly playQueue: Blob[] = [];
  private playing = false;
  private currentUrl: string | null = null;

  constructor(private readonly deps: AzureDeps) {
    this.targetLanguage = deps.targetLanguage;
  }

  get state(): TranslationState {
    return this._state;
  }
  get isActive(): boolean {
    return this._state.kind !== "idle" && this._state.kind !== "failed";
  }
  get sessionAgeS(): number | null {
    return this.isActive && this.startedAtMs > 0 ? (Date.now() - this.startedAtMs) / 1000 : null;
  }

  async start(): Promise<void> {
    const epoch = ++this.startEpoch;
    this.setState({ kind: "connecting" });
    this.lastError = null;
    this.captions.reset();
    try {
      const res = await fetch(this.deps.tokenUrl ?? "/api/speech-token", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.deps.token()}` },
      });
      if (!res.ok) throw new Error(`token ${res.status}`);
      const { token, region } = (await res.json()) as { token: string; region: string };

      // The SDK is CommonJS: some bundler/interop combinations expose it on
      // `.default` instead of as namespace members, so normalize before use.
      const mod = await import("microsoft-cognitiveservices-speech-sdk");
      type SpeechSdk = typeof mod;
      const sdk = (mod as unknown as { default?: SpeechSdk }).default ?? mod;
      if (!sdk?.SpeechTranslationConfig) throw new Error("Speech SDK failed to load");
      if (this.cancelled(epoch)) return; // stopped while fetching/loading — nothing held yet
      const config = sdk.SpeechTranslationConfig.fromAuthorizationToken(token, region);
      config.speechRecognitionLanguage = this.deps.sourceLanguage;
      config.addTargetLanguage(this.deps.targetLanguage);
      config.voiceName = this.deps.voice;

      // Capture the device at full width, then isolate the operator's chosen
      // channel down to mono before the SDK ever sees it (pass-through when no
      // channel is selected). fromStreamInput takes a MediaStream directly, so
      // this is the same path the OpenAI engine uses.
      const rawStream = await navigator.mediaDevices.getUserMedia(
        await captureConstraintsFor(this.deps.inputDeviceId, this.deps.inputChannelCount),
      );
      if (this.cancelled(epoch)) {
        // stop() ran before these tracks existed — release them here or the
        // mic stays held (and its indicator lit) with no owner.
        for (const track of rawStream.getTracks()) track.stop();
        return;
      }
      this.rawStream = rawStream;
      this.extracted = extractInputChannel(rawStream, this.deps.inputChannel);
      // The meter shows the isolated channel PRE-gate: the operator sets the
      // floor by reading the level the gate reads, and a closed gate must not
      // blank the meter — "signal present, below the floor" is the reading.
      this.deps.onLocalStream?.(this.extracted.stream);
      // Gate between extraction and the SDK. If the gate can't be built the
      // session runs ungated — a missing gate costs some noise robustness, a
      // broken capture path costs the whole service.
      let engineStream = this.extracted.stream;
      try {
        const gate = await createNoiseGate(
          engineStream,
          this.deps.getNoiseFloorDb?.() ?? null,
          (message) => this.diag(message, true),
        );
        if (this.cancelled(epoch)) {
          // stop() ran during gate construction; it saw gate === null, so
          // this context is ours to close.
          gate.close();
          return;
        }
        this.gate = gate;
        engineStream = gate.stream;
        this.deps.onGate?.(gate);
      } catch (e) {
        if (this.cancelled(epoch)) return;
        this.diag(`input gate unavailable, running ungated: ${String(e)}`, true);
      }
      const audioConfig = sdk.AudioConfig.fromStreamInput(engineStream);
      const recognizer = new sdk.TranslationRecognizer(config, audioConfig);
      this.recognizer = recognizer;

      // An utterance is flushed when the NEXT one's WAV header arrives — not
      // on `recognized` and not on synthesis-completed. Azure emits the final
      // text before that utterance's audio (flushing there speaks the previous
      // line), and it fires SynthesizingAudioCompleted once per TURN rather
      // than per utterance — so waiting for it glues several WAVs into one
      // blob that decodes to at most its first sentence, and only once the
      // turn finally ends. See UtteranceAssembler for the captured evidence.
      const assembler = this.assembler;
      recognizer.synthesizing = (_s, e) => {
        // Wrapped because an exception thrown in here is swallowed by the SDK:
        // that is how a single bad property access turned into "captions work,
        // audio never plays, nothing logged anywhere".
        try {
          if (this._state.kind !== "live") {
            assembler.discard(); // held — don't speak what was captured
            return;
          }
          const audio = e.result.audio;
          if (audio && audio.byteLength) {
            for (const utterance of assembler.push(new Uint8Array(audio))) this.flush(utterance);
          }
          // End of turn: whatever is still buffered is the last utterance.
          if (e.result.reason === REASON_SYNTHESIS_COMPLETED) this.flush(assembler.complete());
        } catch (err) {
          this.lastError = `audio handler failed: ${String(err)}`;
          console.error("[azure] synthesizing handler threw", err);
          this.notify();
        }
      };
      recognizer.recognized = (_s, e) => {
        if (this._state.kind !== "live") return;
        if (e.result.reason === REASON_TRANSLATED_SPEECH) {
          const text = e.result.translations.get(this.deps.targetLanguage);
          if (text) this.captions.applyDelta(`${text} `);
          this.notify();
        }
      };
      recognizer.canceled = (_s, e) => {
        this.lastError = `Azure: ${e.errorDetails || e.reason}`;
        this.notify();
      };

      await new Promise<void>((resolve, reject) =>
        recognizer.startContinuousRecognitionAsync(() => resolve(), (err) => reject(err)),
      );
      // stop() during the await above already issued stop+close on the
      // recognizer (this.recognizer was assigned before it); just don't go live.
      if (this.cancelled(epoch)) return;

      const el = this.deps.audioElement;
      if (this.deps.outputDeviceId && "setSinkId" in el) {
        void el.setSinkId(this.deps.outputDeviceId).catch(() => {});
      }
      this.startedAtMs = Date.now();
      this.setState({ kind: "live" });
      this.diag(
        `live: ${this.deps.sourceLanguage}→${this.deps.targetLanguage} voice=${this.deps.voice} ` +
          `path=${this.deps.router ? `router(${this.deps.output?.mode}:${this.deps.output?.base})` : "audio-element"}`,
        true,
      );
    } catch (e) {
      // Don't leave the device held open by a half-started session.
      this.releaseCapture();
      if (this.cancelled(epoch)) return; // stop() already put us in idle
      this.lastError = e instanceof Error ? e.message : "Azure start failed";
      this.setState({ kind: "failed", message: this.lastError });
    }
  }

  /// True when stop() has run since this start() attempt began. Checked after
  /// every await in start(); each resume point unwinds whatever that step
  /// created before bailing.
  private cancelled(epoch: number): boolean {
    return epoch !== this.startEpoch;
  }

  /// Release the device: the gate, then the extraction graph, then the raw
  /// tracks we own. Leaving these open holds the mic and blocks the idle
  /// preview.
  private releaseCapture(): void {
    this.gate?.close();
    this.gate = null;
    this.extracted?.close();
    this.extracted = null;
    for (const track of this.rawStream?.getTracks() ?? []) track.stop();
    this.rawStream = null;
  }

  stop(): void {
    this.startEpoch += 1; // cancel any start() still in flight
    const rec = this.recognizer;
    this.recognizer = null;
    if (rec) rec.stopContinuousRecognitionAsync(() => rec.close(), () => rec.close());
    this.releaseCapture();
    this.assembler.discard();
    this.utterancesSpoken = 0;
    this.lastUtteranceAtMs = null;
    this.playQueue.length = 0;
    this.playing = false;
    // Only touch the shared <audio> element when this feed actually owns it —
    // with a router in play it belongs to nobody and may be shared.
    if (!this.deps.router) {
      const el = this.deps.audioElement;
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    if (this.currentUrl) URL.revokeObjectURL(this.currentUrl);
    this.currentUrl = null;
    this.setState({ kind: "idle" });
  }

  toggleHold(): void {
    if (this._state.kind === "live") this.setState({ kind: "holding" });
    else if (this._state.kind === "holding") this.setState({ kind: "live" });
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    if (this.deps.router) this.deps.router.setVolume(this.volume);
    else this.deps.audioElement.volume = this.volume;
  }

  /// A stream carrying what this feed plays, for listeners' phones: a tap off
  /// this feed's router channel. Null on the element path — the store always
  /// provides a router when listener streaming is enabled, so a null here
  /// means listeners were (correctly) never offered this feed.
  async listenerStream(): Promise<MediaStream | null> {
    const { router, output } = this.deps;
    if (!router || !output) return null;
    return router.listenerStream(output);
  }

  /// Speak a finished utterance, if there is one.
  private flush(utterance: ArrayBuffer | null): void {
    if (!utterance) return;
    this.utterancesSpoken += 1;
    this.lastUtteranceAtMs = Date.now();
    this.diag(`utterance ${utterance.byteLength}B → ${this.deps.router ? "router" : "element"}`);
    this.emitUtterance(utterance);
  }

  /// One finished utterance's WAV bytes: either routed to this feed's output
  /// channel (multi-language) or played on the <audio> element (single).
  private emitUtterance(bytes: ArrayBuffer): void {
    const { router, output } = this.deps;
    if (router && output) {
      router.enqueue(bytes, output);
      return;
    }
    this.enqueue(new Blob([bytes], { type: "audio/wav" }));
  }

  private enqueue(blob: Blob): void {
    this.playQueue.push(blob);
    this.playNext();
  }

  private playNext(): void {
    if (this.playing) return;
    const next = this.playQueue.shift();
    if (!next) return;
    this.playing = true;
    const url = URL.createObjectURL(next);
    this.currentUrl = url;
    const el = this.deps.audioElement;
    // srcObject takes precedence over src per spec — if the OpenAI engine ever
    // ran in this tab it left a MediaStream here, which would silently swallow
    // every src we set. Clear it before assigning.
    el.srcObject = null;
    el.src = url;
    el.volume = this.volume;
    // Advance on ended OR error OR a duration-based watchdog. Chaining purely
    // on `onended` deadlocks the queue if that event never arrives (blocked
    // playback, a device switch), which surfaces as silence and then a burst.
    let advanced = false;
    const advance = () => {
      if (advanced) return;
      advanced = true;
      clearTimeout(watchdog);
      URL.revokeObjectURL(url);
      if (this.currentUrl === url) this.currentUrl = null;
      this.playing = false;
      this.playNext();
    };
    const watchdog = setTimeout(advance, 15000);
    el.onended = advance;
    el.onerror = () => {
      this.lastError = "audio element failed to play an utterance";
      this.notify();
      advance();
    };
    void el
      .play()
      .then(() => this.diag(`element playing (sink=${(el as HTMLAudioElement & { sinkId?: string }).sinkId || "default"}, vol=${el.volume})`))
      .catch((e) => {
        // Reported, not swallowed: this used to present as silence with no clue.
        this.lastError = `audio playback blocked: ${String(e)}`;
        this.diag(`element play() REJECTED: ${String(e)}`, true);
        this.playing = false;
        this.notify();
      });
  }

  /// Console always; Diagnostics event log for the first few, so the operator
  /// can report where the audio chain stopped without opening devtools.
  private diag(message: string, always = false): void {
    console.debug(`[azure:${this.deps.targetLanguage}] ${message}`);
    if (!always && this.diagBudget <= 0) return;
    if (!always) this.diagBudget -= 1;
    this.deps.onDiag?.(message);
  }

  private setState(state: TranslationState): void {
    this._state = state;
    this.notify();
  }

  private notify(): void {
    this.onChange?.();
  }
}
