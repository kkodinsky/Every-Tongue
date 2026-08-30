import { CaptionBuffer } from "../lib/captionBuffer";
import {
  buildAudioChunk,
  buildGeminiSetup,
  CAPTURE_WORKLET_SOURCE,
  floatToPcm16Base64,
  GEMINI_INPUT_RATE,
  GEMINI_OUTPUT_RATE,
  geminiWsUrl,
  parseGeminiMessage,
  pcm16Base64ToFloat,
  planReconnect,
} from "../lib/geminiLive";
import {
  interpreterBleedWarning,
  NO_SCRIPT_SWITCHES,
  noteSourceText,
  type ScriptSwitches,
} from "../lib/interpreterBleed";
import { createNoiseGate, type NoiseGate } from "../lib/noiseGate";
import type { OutputSpec } from "../lib/outputChannels";
import { NO_SPOKEN_AUDIO, noteSpokenChunk, type SpokenAudio } from "../lib/spokenAudio";
import type { TranslationState } from "../lib/stateMachine";
import type { ChannelHandle } from "../ui/store";
import { captureConstraintsFor } from "./audioDevices";
import { extractInputChannel, type ExtractedInput } from "./channelExtract";
import type { OutputRouter } from "./outputRouter";

/// The Gemini Live Translate engine, browser side. Speech in, translated
/// speech out over one WebSocket — the Google analogue of the OpenAI realtime
/// path. Lost the 2026-07-31 benchmark on code-switched bilingual church
/// audio, but WON the 2026-08-09 re-benchmark on clean single-language
/// English (the conference condition) against Azure on translation quality —
/// see docs/asr-benchmark-2026-07-30/gemini-live-translate-notes.md.
///
/// Runs one feed per instance; simultaneous languages are N instances, each
/// its own WebSocket session (the API takes exactly one targetLanguageCode
/// per session), routed to its own output channel via the shared router —
/// the same shape as the Azure multi-feed path. No session rotation yet.
export interface GeminiDeps {
  targetLanguage: string;
  /// The church's own Gemini API key, read at connect time rather than held —
  /// the operator can change which key is selected between services and the
  /// next session picks it up without a reload.
  ///
  /// Returns null when no key is selected, which start() reports as the setup
  /// step it is rather than as an engine failure. There is no server fallback:
  /// the console became bring-your-own-key only on 2026-08-19, so a missing key
  /// means nobody has finished setup, not that a mint failed.
  apiKey: () => string | null;
  wsUrl?: string;
  inputDeviceId: string | null;
  inputChannel: number | null;
  inputChannelCount: number;
  outputDeviceId: string | null;
  onLocalStream?: (stream: MediaStream) => void;
  getNoiseFloorDb?: () => number | null;
  onGate?: (gate: NoiseGate) => void;
  /// When present, translated audio is routed through the shared router to a
  /// specific output channel (required for two languages at once). Without
  /// it, playback uses this channel's own whole-device context.
  router?: OutputRouter;
  output?: OutputSpec;
  /// A feed that exists only for phones: build the playback graph and its
  /// listener tap, but do NOT connect it to any speaker.
  ///
  /// This is how an on-demand language stays out of the room. The headsets are
  /// wired to fixed channels of the Dante interface that the operator assigned;
  /// a feed nobody assigned has nowhere to go, and the alternatives are both
  /// wrong — routing it would put Korean on somebody else's headset channel,
  /// and letting it reach the default destination would play it out loud over
  /// whatever the booth laptop's output happens to be. So the graph terminates
  /// at the MediaStreamDestination that listenerStream() taps, and nowhere else.
  ///
  /// Only meaningful without a `router`; a routed feed is by definition one the
  /// operator has given a channel to.
  listenersOnly?: boolean;
  /// Shown in the UI so the operator can tell the feeds apart.
  label?: string;
  /// Operator terminology guidance (religious register, scripture-reference
  /// handling), sent as the session's systemInstruction when non-empty.
  glossary?: string | null;
  /// The church has a human interpreter on stage. Composes a second, prose
  /// request for what `echoTargetLanguage: false` already asks for as a flag —
  /// see INTERPRETER_INSTRUCTION. Read at connect time like the key, so a
  /// setting changed between services is picked up by the next session.
  interpreterInRoom?: boolean;
  onDiag?: (message: string) => void;
}

/// ~250 ms of input per socket message: small enough to stay conversational,
/// large enough that a background-tab timer throttle can't starve the stream.
const SEND_BATCH_SAMPLES = GEMINI_INPUT_RATE / 4;

export class GeminiChannel implements ChannelHandle {
  captions = new CaptionBuffer();
  lastError: string | null = null;
  readonly isRotating = false;
  targetLanguage: string;
  onChange: (() => void) | null = null;
  /// Output telemetry (see ChannelHandle): what the room has actually been
  /// given, as opposed to what the recognizer thinks it heard. Derived from the
  /// arriving audio in lib/spokenAudio.ts — this engine reports no turn
  /// boundary — and counted for BOTH playback paths, routed and whole-device.
  utterancesSpoken = 0;
  lastUtteranceAtMs: number | null = null;

  private _state: TranslationState = { kind: "idle" };
  /// stop() bumps this; start() re-checks after every await, so a session torn
  /// down mid-handshake cannot come back to life.
  private startEpoch = 0;
  private startedAtMs = 0;
  private diagBudget = 8;
  private ws: WebSocket | null = null;
  private rawStream: MediaStream | null = null;
  private extracted: ExtractedInput | null = null;
  private gate: NoiseGate | null = null;
  private captureContext: AudioContext | null = null;
  private playContext: AudioContext | null = null;
  private playGain: GainNode | null = null;
  /// Listener-phone tap off the playback gain; built lazily on first join.
  private listenerTap: MediaStreamAudioDestinationNode | null = null;
  /// Settles once the playback graph exists (or the start failed/stopped), so
  /// a phone joining while the socket is still connecting waits for the graph
  /// instead of being refused with "no listener feed available".
  private playbackReady: Promise<void> = Promise.resolve();
  private playbackReadyResolve: (() => void) | null = null;
  /// Next free slot on the playback clock; incoming chunks are scheduled
  /// back-to-back from here so continuous speech never gaps or overlaps.
  private playHead = 0;
  private volume = 1;
  /// Running utterance tally. Deliberately NOT reset by start(): this engine's
  /// session cap makes a reconnect every ~10 minutes ordinary operation, and an
  /// operator watching the count wants the service's total, not the current
  /// socket's. stop() clears it, so the next Go Live counts from zero.
  private spoken: SpokenAudio = NO_SPOKEN_AUDIO;
  /// What the SOURCE transcript has looked like, alphabet-wise — the evidence
  /// behind `interpreterBleed`. Like the utterance tally, deliberately NOT
  /// reset by start(): a reconnect every ~10 minutes is ordinary operation on
  /// this engine, and whether the desk is sending two voices is a fact about
  /// the wiring, not about this socket. stop() clears it.
  ///
  /// null once the watch has disabled itself after a failure. Detection must
  /// never be able to take a service down, so a throw here retires the watch
  /// permanently instead of repeating on the next delta.
  private sourceScripts: ScriptSwitches | null = NO_SCRIPT_SWITCHES;
  private pending: Float32Array[] = [];
  private pendingLength = 0;
  /// Pending automatic restart after a dropped socket; cleared by stop() so a
  /// stopped feed can never come back to life on a timer.
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /// True once the server acknowledged THIS socket's setup. A close before it
  /// arrives means the setup itself was refused, not that the session ended.
  private setupAcknowledged = false;
  /// Whether this socket asked for the session cap to be lifted, and whether
  /// the model has already refused it. Per-channel and sticky: once refused we
  /// never ask again for the life of the feed.
  private askedToLiftCap = false;
  private capLiftRefused = false;

  constructor(private readonly deps: GeminiDeps) {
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
    this.setupAcknowledged = false; // per socket, not per channel
    this.captions.reset();
    this.playbackReady = new Promise((resolve) => {
      this.playbackReadyResolve = resolve;
    });
    try {
      const apiKey = this.deps.apiKey();
      if (!apiKey) {
        throw new Error(
          "No Gemini API key selected — add this church's key in Settings.",
        );
      }
      if (this.cancelled(epoch)) return;

      // Capture: device at full width → isolate the chosen channel → gate —
      // the identical front half of the routed playback path.
      const rawStream = await navigator.mediaDevices.getUserMedia(
        await captureConstraintsFor(this.deps.inputDeviceId, this.deps.inputChannelCount),
      );
      if (this.cancelled(epoch)) {
        for (const track of rawStream.getTracks()) track.stop();
        return;
      }
      this.rawStream = rawStream;
      this.extracted = extractInputChannel(rawStream, this.deps.inputChannel, (message) =>
        this.diag(message, true),
      );
      this.deps.onLocalStream?.(this.extracted.stream);

      let engineStream = this.extracted.stream;
      try {
        const gate = await createNoiseGate(
          engineStream,
          this.deps.getNoiseFloorDb?.() ?? null,
          (message) => this.diag(message, true),
        );
        if (this.cancelled(epoch)) {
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

      // Socket first, then audio: setup must be acknowledged before chunks.
      const ws = new WebSocket(
        this.deps.wsUrl
          ? `${this.deps.wsUrl}?key=${encodeURIComponent(apiKey)}`
          : geminiWsUrl(apiKey),
      );
      this.ws = ws;
      ws.onclose = (e) => {
        if (this._state.kind === "idle") return; // our own stop()
        this.handleDrop(`Gemini socket closed (${e.code}${e.reason ? ` ${e.reason}` : ""})`);
      };
      ws.onmessage = (e) => void this.onSocketMessage(e.data as string | Blob);

      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("Gemini socket failed to connect"));
        setTimeout(() => reject(new Error("Gemini socket open timed out")), 15000);
      });
      if (this.cancelled(epoch)) return; // stop() closed the socket already
      // Ask for the duration cap to be lifted unless this model has already
      // refused; handleDrop watches for that refusal and clears the flag.
      this.askedToLiftCap = !this.capLiftRefused;
      ws.send(
        JSON.stringify(
          buildGeminiSetup(this.targetLanguage, undefined, this.deps.glossary ?? null, {
            liftSessionCap: this.askedToLiftCap,
            interpreterInRoom: this.deps.interpreterInRoom ?? false,
          }),
        ),
      );

      await this.startCapturePump(engineStream);
      if (this.cancelled(epoch)) return;
      await this.startPlayback();
      if (this.cancelled(epoch)) return;

      this.startedAtMs = Date.now();
      // A session that reached live paid off whatever backoff got us here, so
      // the NEXT drop starts its ladder from the bottom again. Gemini's
      // duration cap fires every ~10 min forever; without this reset the
      // delays would compound until the gap was minutes long.
      this.reconnectAttempt = 0;
      this.setState({ kind: "live" });
      this.diag(
        `live: auto→${this.targetLanguage} ` +
          `path=${
            this.deps.router
              ? `router(${this.deps.output?.mode}:${this.deps.output?.base})`
              : this.deps.listenersOnly
                ? "phones-only"
                : "whole-device"
          } ` +
          `auth=own-key${this.deps.glossary ? " glossary" : ""}`,
        true,
      );
    } catch (e) {
      this.releaseEverything();
      if (this.cancelled(epoch)) return;
      this.lastError = e instanceof Error ? e.message : "Gemini start failed";
      this.setState({ kind: "failed", message: this.lastError });
    }
  }

  /// True when stop() has run since this start() attempt began — checked
  /// after every await in start() — the epoch guard against a resurrected session.
  private cancelled(epoch: number): boolean {
    return epoch !== this.startEpoch;
  }

  /// The socket went away and we didn't ask it to. Reconnect ourselves.
  ///
  /// The Live API caps a session's duration and then hangs up — observed live
  /// on 2026-08-13 as `1008 Connection aborted because the client failed to
  /// close the connection after receiving a GoAway signal once the session
  /// duration expired`, every ~10 minutes. This channel used to go straight to
  /// `failed` and sit there, so a conference feed died on a fixed clock and
  /// stayed dead until somebody in the booth noticed and clicked Go Live.
  ///
  /// A drop is therefore NORMAL operation for this engine, not an error, and
  /// the channel restarts itself: the first attempt is immediate (the cap is
  /// expected, there is nothing to back off from) and later ones step back so a
  /// genuinely broken credential or a dead network can't spin.
  ///
  /// Everything the old session held is released first. start() only releases
  /// on its own failure path, so without this each cycle would strand a mic
  /// stream and two AudioContexts — an hour of service is six leaks.
  private handleDrop(message: string): void {
    if (this.reconnectTimer !== null) return; // one restart per drop
    this.lastError = message;

    // Closed before the setup was ever acknowledged, having asked for the cap
    // lift: the model refused the field (it closes 1007 on anything it does
    // not know). Drop the request for good and come straight back on the
    // field-verified baseline. The ladder is reset rather than advanced —
    // this is a self-correcting first connect, not a failure to back off
    // from, and it can only happen once because capLiftRefused is sticky.
    if (this.askedToLiftCap && !this.setupAcknowledged) {
      this.capLiftRefused = true;
      this.reconnectAttempt = 0;
      this.diag(`${message} — model refused contextWindowCompression, retrying without it`, true);
    }

    const plan = planReconnect(this.reconnectAttempt);
    if (plan.kind === "giveUp") {
      this.diag(`${message} — giving up after ${this.reconnectAttempt} attempts`, true);
      this.setState({ kind: "failed", message });
      return;
    }
    const { attempt, delayMs } = plan;
    this.reconnectAttempt = attempt;
    this.ws = null; // the dead socket, so the capture pump stops offering it audio
    this.releaseEverything();
    this.setState({ kind: "reconnecting", attempt });
    this.diag(`${message} — reconnecting in ${delayMs} ms (attempt ${attempt})`, true);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // stop() may have run while the timer was pending; it clears the timer,
      // but a timer that already fired is caught here by the idle state.
      if (this._state.kind === "idle") return;
      void this.start();
    }, delayMs);
  }

  /// 16 kHz capture context + the tested capture worklet; batches ~250 ms of
  /// mono samples per socket message.
  private async startCapturePump(stream: MediaStream): Promise<void> {
    const context = new AudioContext({ sampleRate: GEMINI_INPUT_RATE });
    this.captureContext = context;
    const workletUrl = URL.createObjectURL(
      new Blob([CAPTURE_WORKLET_SOURCE], { type: "application/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
    const source = context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(context, "pcm-capture");
    // The worklet's output is silence; the zero-gain tail keeps the graph
    // pulled without ever being audible.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(capture);
    capture.connect(mute);
    mute.connect(context.destination);

    capture.port.onmessage = (e: MessageEvent<Float32Array>) => {
      // Hold = the operator muted the room: drop input instead of pausing the
      // socket, so resume is instant.
      if (this._state.kind !== "live") return;
      this.pending.push(e.data);
      this.pendingLength += e.data.length;
      if (this.pendingLength < SEND_BATCH_SAMPLES) return;
      const joined = new Float32Array(this.pendingLength);
      let offset = 0;
      for (const block of this.pending) {
        joined.set(block, offset);
        offset += block.length;
      }
      this.pending = [];
      this.pendingLength = 0;
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(buildAudioChunk(floatToPcm16Base64(joined))));
      }
    };
  }

  /// 24 kHz playback context pointed at the chosen output device where the
  /// browser allows it; chunks are scheduled gaplessly from `playHead`.
  /// With a router, playback (and the listener tap) lives in the router's
  /// graph instead — nothing to build here.
  private async startPlayback(): Promise<void> {
    if (this.deps.router) {
      this.playbackReadyResolve?.();
      this.playbackReadyResolve = null;
      return;
    }
    const options: AudioContextOptions = { sampleRate: GEMINI_OUTPUT_RATE };
    // A phone-only feed is never pointed at the house interface: it has no
    // business holding a sink on hardware the service is playing through.
    if (this.deps.outputDeviceId && !this.deps.listenersOnly) {
      (options as AudioContextOptions & { sinkId?: string }).sinkId = this.deps.outputDeviceId;
    }
    const context = new AudioContext(options);
    this.playContext = context;
    const gain = context.createGain();
    gain.gain.value = this.volume;
    // The one line that decides whether this feed is audible in the building.
    // Left unconnected, the graph is still rendered — listenerStream() hangs a
    // MediaStreamDestination off this same gain, and that IS a destination, so
    // the context pulls the chain for the phones without a speaker hearing it.
    if (!this.deps.listenersOnly) gain.connect(context.destination);
    this.playGain = gain;
    this.playHead = 0;
    await context.resume().catch(() => {});
    this.playbackReadyResolve?.();
    this.playbackReadyResolve = null;
  }

  /// A stream carrying what this feed plays, for listeners' phones: the
  /// router-channel tap when routed, else a MediaStreamDestination tap off
  /// the playback gain. Either way phones follow the operator's volume and
  /// hold exactly like the room does.
  async listenerStream(): Promise<MediaStream | null> {
    const { router, output } = this.deps;
    if (router && output) return router.listenerStream(output);
    await this.playbackReady;
    const context = this.playContext;
    const gain = this.playGain;
    if (!context || !gain) return null;
    if (!this.listenerTap) {
      this.listenerTap = context.createMediaStreamDestination();
      gain.connect(this.listenerTap);
    }
    return this.listenerTap.stream;
  }

  private async onSocketMessage(data: string | Blob): Promise<void> {
    const text = typeof data === "string" ? data : await data.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    for (const event of parseGeminiMessage(parsed)) {
      switch (event.kind) {
        case "inputDelta":
          // The recognizer's transcript of what went IN. Requested in the
          // setup message since this engine shipped, parsed since then too,
          // and until now dropped on the floor here. It is the only place the
          // console can see what the desk is actually sending it.
          if (this._state.kind === "live") this.watchSource(event.text);
          break;
        case "outputDelta":
          if (this._state.kind === "live") {
            this.captions.applyDelta(event.text);
            this.notify();
          }
          break;
        case "audio":
          if (this._state.kind === "live") this.schedule(pcm16Base64ToFloat(event.base64));
          break;
        case "setupComplete":
          // Proof the setup was accepted whole — including the cap lift, if we
          // asked for it. handleDrop reads this to tell a refused field apart
          // from a session that simply ran its course.
          this.setupAcknowledged = true;
          this.diag(`setup acknowledged${this.askedToLiftCap ? " (session cap lifted)" : ""}`);
          break;
        default:
          break;
      }
    }
  }

  /// Whether this feed's source transcript looks like two languages on one
  /// channel, as a sentence for the operator — or null when it doesn't.
  ///
  /// Takes the clock rather than reading it so the answer stays live: the
  /// alarm fades on its own once the switches age out of the window, without
  /// needing another delta to arrive and clear it.
  interpreterBleed(nowMs: number): string | null {
    return this.sourceScripts === null
      ? null
      : interpreterBleedWarning(this.sourceScripts, nowMs);
  }

  /// Fold one source-transcript delta into the bleed watch.
  ///
  /// STRICTLY ADDITIVE, in listenerBroadcast.ts's sense: this observes a
  /// message the channel was already receiving and produces a string. It
  /// touches no capture path, no gate, no socket. If every line of it fails
  /// the service is unaffected — and the catch is what enforces that rather
  /// than trusting the string handling above it, because this runs inside the
  /// socket's message loop and a throw here would take the message with it.
  ///
  /// Renders only on a CHANGE of verdict. Deltas land many times a second and
  /// a notify() per delta would make this the most expensive thing on the
  /// screen, for a line that says the same thing it said a moment ago.
  private watchSource(text: string): void {
    const prior = this.sourceScripts;
    if (prior === null) return;
    try {
      const atMs = Date.now();
      const before = interpreterBleedWarning(prior, atMs) !== null;
      const next = noteSourceText(prior, text, atMs);
      this.sourceScripts = next;
      if ((interpreterBleedWarning(next, atMs) !== null) !== before) this.notify();
    } catch (e) {
      this.sourceScripts = null;
      this.diag(`interpreter watch stopped: ${String(e)}`, true);
    }
  }

  private schedule(samples: Float32Array): void {
    const { router, output } = this.deps;
    if (router && output) {
      router.schedulePcm(samples, GEMINI_OUTPUT_RATE, output);
      this.noteSpoken(samples.length);
      return;
    }
    const context = this.playContext;
    const gain = this.playGain;
    if (!context || !gain || samples.length === 0) return;
    const buffer = context.createBuffer(1, samples.length, GEMINI_OUTPUT_RATE);
    buffer.getChannelData(0).set(samples);
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(gain);
    // 50 ms of slack when the queue has drained, else butt-joined to the
    // previous chunk.
    this.playHead = Math.max(this.playHead, context.currentTime + 0.05);
    node.start(this.playHead);
    this.playHead += buffer.duration;
    this.noteSpoken(samples.length);
  }

  /// Audio has just been handed to an output. Counted only here — after the
  /// scheduling that actually makes sound — so the readout can never report a
  /// feed as Flowing on chunks that were dropped for want of a playback graph.
  private noteSpoken(sampleCount: number): void {
    if (sampleCount <= 0) return;
    const before = this.spoken.count;
    this.spoken = noteSpokenChunk(this.spoken, Date.now(), sampleCount / GEMINI_OUTPUT_RATE);
    this.utterancesSpoken = this.spoken.count;
    this.lastUtteranceAtMs = this.spoken.lastAtMs;
    // Chunks land many times a second, and a render per chunk would make this
    // the most expensive thing on the screen. A new utterance is a real event
    // and gets one; the "last N s ago" age is redrawn by the app's 1 s tick.
    if (this.spoken.count !== before) this.notify();
  }

  stop(): void {
    this.startEpoch += 1;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    // Per-session totals: a reconnect keeps counting, ending the service does not.
    this.spoken = NO_SPOKEN_AUDIO;
    this.utterancesSpoken = 0;
    this.lastUtteranceAtMs = null;
    // Ends the service's bleed evidence, and re-arms a watch that had disabled
    // itself — next Sunday starts from nothing observed, either way.
    this.sourceScripts = NO_SCRIPT_SWITCHES;
    const ws = this.ws;
    this.ws = null;
    this.setState({ kind: "idle" }); // before close() so onclose sees idle
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    this.releaseEverything();
  }

  private releaseEverything(): void {
    this.gate?.close();
    this.gate = null;
    this.extracted?.close();
    this.extracted = null;
    for (const track of this.rawStream?.getTracks() ?? []) track.stop();
    this.rawStream = null;
    void this.captureContext?.close().catch(() => {});
    this.captureContext = null;
    void this.playContext?.close().catch(() => {});
    this.playContext = null;
    this.playGain = null;
    this.listenerTap = null;
    // Settle any join still waiting on the graph — it reads the nulls above
    // and correctly yields no feed, rather than hanging that phone forever.
    this.playbackReadyResolve?.();
    this.playbackReadyResolve = null;
    this.pending = [];
    this.pendingLength = 0;
    this.playHead = 0;
  }

  toggleHold(): void {
    if (this._state.kind === "live") this.setState({ kind: "holding" });
    else if (this._state.kind === "holding") this.setState({ kind: "live" });
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    if (this.deps.router) this.deps.router.setVolume(this.volume);
    else if (this.playGain) this.playGain.gain.value = this.volume;
  }

  private diag(message: string, always = false): void {
    console.debug(`[gemini:${this.targetLanguage}] ${message}`);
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
