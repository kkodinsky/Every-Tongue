import {
  captureConstraintsFor,
  isAliasDeviceId,
  primeAndEnumerate,
  probeChannelCount,
  resolveDevice,
  type AudioDeviceList,
} from "../channel/audioDevices";
import { extractInputChannel, type ExtractedInput } from "../channel/channelExtract";
import { ListenerBroadcast, type ListenerFeed } from "../channel/listenerBroadcast";
import { SignalClient, type RoomFeed } from "../lib/signaling";
import { GeminiChannel } from "../channel/geminiChannel";
import { OutputRouter } from "../channel/outputRouter";
import { geminiTargetName } from "../lib/geminiLive";
import {
  describeOutputSpec,
  type OutputSpec,
  parseOutputSpec,
  planOutputRouting,
  probeOutputChannelCount,
  WHOLE_DEVICE,
} from "../lib/outputChannels";
import { makeToneWav, TEST_TONE_SECONDS } from "../lib/testTone";
import type { NoiseGate } from "../lib/noiseGate";
import type { CaptionBuffer, CaptionLine } from "../lib/captionBuffer";
import { Account } from "../lib/account";
import { Settings, type ChannelSlot } from "../lib/settings";
import {
  canOperate,
  credentialFor,
  SPEECH_LEVEL_DBFS,
  type Credential,
  type SetupSnapshot,
} from "../lib/setup";
import type { TranslationState } from "../lib/stateMachine";
import { ErrorLog } from "./errorLog";
import { initialScreen, resolveScreen, type ScreenId } from "./router";

/// The subset of TranslationChannel the store drives. Declared as an interface
/// so tests can substitute a hand-drivable fake with no peer connection.
export interface ChannelHandle {
  readonly state: TranslationState;
  readonly captions: Pick<CaptionBuffer, "lines">;
  readonly captionGapS: number | null;
  readonly lastError: string | null;
  readonly isRotating: boolean;
  readonly isActive: boolean;
  readonly sessionAgeS: number | null;
  /// Output telemetry, optional because it is engine-specific: an engine that
  /// speaks in discrete utterances can count them, while the OpenAI engine
  /// streams continuous speech-to-speech with no boundaries to count.
  /// Undefined means "this engine has no utterance data" — the UI must render
  /// a dash, not 0.
  readonly utterancesSpoken?: number;
  readonly lastUtteranceAtMs?: number | null;
  /// Whether this feed's SOURCE transcript looks like two languages on one
  /// input channel, as a sentence to show the operator (lib/interpreterBleed).
  /// Takes the clock so the answer stays live rather than sticking after the
  /// desk is fixed. Optional: it needs a source transcript, which is an
  /// engine-specific thing to have, and a fake in a test has none.
  interpreterBleed?(nowMs: number): string | null;
  targetLanguage: string;
  onChange: (() => void) | null;
  start(): void;
  stop(): void;
  toggleHold(): void;
  setVolume(volume: number): void;
  /// A stream carrying exactly what this feed plays, for listeners' phones —
  /// null when the feed can't provide one (yet). Optional so hand-rolled test
  /// fakes without a tap keep compiling; a missing method means no feed.
  listenerStream?(): Promise<MediaStream | null>;
}

export interface StoreDeps {
  settings: Settings;
  audioElement: HTMLAudioElement | null;
  now?: () => number;
  /// The church this console belongs to. Injected so tests can pass a stub (or
  /// nothing); the default builds one that reports "unconfigured" whenever the
  /// deployment has no Supabase set, which is what keeps accounts optional.
  account?: Account;
  /// Injected so the store can be tested without a real WebRTC channel; the
  /// default builds the production TranslationChannel.
  /// Builds one feed. Takes the whole SLOT rather than a language, because a
  /// feed is a language plus the output channel it is routed to, and the two
  /// cannot be chosen independently. Tests substitute a fake here.
  createChannel?: (slot: ChannelSlot, onChange: () => void) => ChannelHandle;
}

/// App-level state that outlives any single screen. Crucially the channel and
/// the <audio> sink live here, not in a screen, so navigating between Live /
/// Settings / Diagnostics during a service never tears down translation.
export class AppStore {
  readonly settings: Settings;
  readonly account: Account;
  /// The first-run walkthrough, set by the app shell. Held here so a screen can
  /// offer to re-run it without reaching for the shell — and optional, because
  /// tests build a store with no UI around it at all.
  tour: { start(): void; readonly isRunning: boolean } | null = null;
  readonly errorLog = new ErrorLog();
  /// Every running translation feed. One for OpenAI;
  /// two when the church runs simultaneous languages on separate Dante
  /// channels. Empty when idle.
  channels: ChannelHandle[] = [];
  devices: AudioDeviceList | null = null;
  deviceError: string | null = null;
  /// Channels the selected input device exposes; drives the channel picker.
  inputChannelCount = 1;
  /// Output channels the selected output device exposes; drives the per-feed
  /// output picker (mono channel vs stereo pair).
  outputChannelCount = 2;
  volume = 1;
  liveSinceMs: number | null = null;
  /// The current input MediaStream (preview while idle, live capture while
  /// running) so a screen's VU meter can attach without owning capture.
  inputStream: MediaStream | null = null;
  /// Loudest level the meter has reported since this input was selected. Setup
  /// reads it as proof the desk send is reaching the laptop; it resets with the
  /// device, because a peak measured on the interface says nothing about the
  /// laptop mic someone just switched to.
  inputPeakDbfs: number | null = null;

  private readonly audioElement: HTMLAudioElement | null;
  private readonly now: () => number;
  private readonly createChannel: (slot: ChannelSlot, onChange: () => void) => ChannelHandle;
  private readonly subscribers = new Set<() => void>();
  private lastLoggedStateKind: string | null = null;
  private lastLoggedError: string | null = null;
  private lastLoggedBleed: string | null = null;
  /// Preview capture (idle) kept separate from the live channel's capture so
  /// the raw device stream can be stopped even when the meter shows an
  /// isolated channel.
  private previewRaw: MediaStream | null = null;
  private previewExtract: ExtractedInput | null = null;
  /// Shared across simultaneous feeds — one AudioContext per output device.
  private router: OutputRouter | null = null;
  /// Listener streaming to phones. Strictly additive: it reads taps off the
  /// feeds and can be stopped at any moment without touching the house feed.
  private broadcast: ListenerBroadcast | null = null;
  /// The OpenAI engine's listener tap. Its remote stream is played on the
  /// <audio> element and never routed, so listeners need this persistent
  /// WebAudio tap of it — created per Go Live (inside the click; a context
  /// born outside a gesture starts suspended = every phone silent), re-pointed
  /// on every rotation, closed in stopLive.
  /// Live noise-gate handles, one per running capture path, so the Live
  /// screen's floor slider moves every feed's gate at once. Engine rotations
  /// add fresh handles; closed ones are dropped on the next adjustment.
  private readonly gates = new Set<NoiseGate>();

  /// The primary feed. Most UI (status pill, elapsed clock) reflects this one;
  /// kept as a getter so single-channel screens work unchanged.
  get channel(): ChannelHandle | null {
    return this.channels[0] ?? null;
  }

  // MARK: - Readiness

  /// Whether this console can reach a translator at all — which now means one
  /// thing only: the church has selected its own provider key. The gate on Go
  /// Live and on navigation.
  get canOperate(): boolean {
    return canOperate(this.credentialInputs);
  }

  /// Which account a session bills to, for anywhere the console reports it.
  get credential(): Credential {
    return credentialFor(this.credentialInputs);
  }

  private get credentialInputs() {
    return { hasOwnKey: this.settings.geminiKeys.active() !== null };
  }

  /// A screen's VU meter reporting what it just measured. Only the peak is
  /// kept: setup asks whether signal has EVER arrived, and a question about
  /// "ever" cannot be answered by the level in this animation frame.
  noteInputLevel(dbfs: number): void {
    if (this.inputPeakDbfs !== null && dbfs <= this.inputPeakDbfs) return;
    const wasBelow = (this.inputPeakDbfs ?? -Infinity) < SPEECH_LEVEL_DBFS;
    const wasAtRisk = this.inputSilenceRisk !== null;
    this.inputPeakDbfs = dbfs;
    // Only redraw when the answer changed. The meter reports 60 times a
    // second, and re-rendering the console at that rate would make the setup
    // list the most expensive screen in the app. Two answers depend on the
    // peak: whether setup has seen signal, and whether the gate is closed over
    // everything this input has ever produced.
    if (wasBelow && dbfs >= SPEECH_LEVEL_DBFS) this.emit();
    else if (wasAtRisk && this.inputSilenceRisk === null) this.emit();
  }

  /// The gate is holding back everything this input has ever produced — or null
  /// when it isn't. One sentence, read by both the rail and the event log, so
  /// the screen and the record can never disagree.
  ///
  /// This is the console's one blind spot made visible. The VU meter reads
  /// PRE-gate, deliberately (the operator has to see signal the gate is
  /// correctly holding back), which means a gate closed over EVERYTHING looks
  /// exactly like a healthy input. And that state arrives by itself: a church's
  /// `inputFloorDb` travels with the account while device ids deliberately
  /// cannot (lib/consoleConfig.ts), so a floor set for a hot desk send lands on
  /// a volunteer's laptop microphone 15 dB below it and closes over the room.
  ///
  /// Scoped to the gate on purpose. "This input has never carried any signal"
  /// is the Setup screen's job, said there with instructions; repeating it on
  /// the operating surface before every service would teach the booth to read
  /// past this line, and then it would be missing on the one Sunday it matters.
  ///
  /// It never blocks the transport. Going live before anybody has spoken into
  /// the mic is ordinary — a pre-service booth is supposed to be quiet — so
  /// refusing here would invent a Sunday-morning failure to prevent a warning.
  get inputSilenceRisk(): string | null {
    const floor = this.settings.inputFloorDb;
    if (floor === null) return null; // gate off: nothing held back
    const peak = this.inputPeakDbfs;
    if (peak === null) {
      return `Gate is at ${floor} dBFS and no level has been measured on this input yet.`;
    }
    if (peak <= floor) {
      return (
        `Gate closed — the loudest signal so far (${peak.toFixed(1)} dBFS) ` +
        `is under the ${floor} dBFS mark.`
      );
    }
    return null;
  }

  /// The input channel is carrying two voices — or null when it isn't. One
  /// sentence, read by both the rail and the event log, exactly like
  /// inputSilenceRisk above, so the screen and the record cannot disagree.
  ///
  /// This is the console's OTHER blind spot made visible. A human interpreter
  /// takes turns with the speaker on stage; if their channel is summed into
  /// the send this console is given, the engine translates them too and every
  /// line comes out twice, half of it a translation of a translation. That ran
  /// for most of a service on 2026-08-30 before the sound team found it by
  /// pulling a fader, and the only thing that ever noticed was confused
  /// listeners several minutes later.
  ///
  /// It never touches capture, and it never blocks the transport. The fix is a
  /// routing change at the desk — an aux carrying only the speaker's mic —
  /// which is a thing a person does, not a thing this console can do. Anything
  /// automatic here would be the gate deciding who is speaking from how loud
  /// they are, and the interpreter is usually the louder of the two.
  ///
  /// Reads every feed, not just the first: two simultaneous languages are two
  /// sockets transcribing the same audio, so both see it, and one line is what
  /// the operator needs.
  get interpreterBleed(): string | null {
    const nowMs = this.now();
    for (const channel of this.channels) {
      const warning = channel.interpreterBleed?.(nowMs);
      if (warning) return warning;
    }
    return null;
  }

  /// Everything the setup checklist reads, flattened. Built here because only
  /// the store knows both the saved settings and the probed devices; the rules
  /// themselves live in lib/setup.ts, where they can be tested without a
  /// browser.
  get setupSnapshot(): SetupSnapshot {
    const label = (id: string | null, list: AudioDeviceList["inputs"] | undefined) =>
      id === null ? null : (list?.find((d) => d.deviceId === id)?.label ?? null);
    const result = this.audioTestResult;
    return {
      ...this.credentialInputs,
      languages: this.configuredLanguages(),
      devicesAvailable: this.devices !== null,
      inputDeviceLabel: label(this.settings.inputDeviceId, this.devices?.inputs),
      outputDeviceLabel: label(this.settings.outputDeviceId, this.devices?.outputs),
      inputHasSignal: (this.inputPeakDbfs ?? -Infinity) >= SPEECH_LEVEL_DBFS,
      outputTest:
        result === null || result === "testing…"
          ? null
          : result.startsWith("✓")
            ? "pass"
            : "fail",
      listenersEnabled: this.settings.listenersEnabled,
      fixedRoomCode: this.settings.fixedRoomCode,
    };
  }

  /// The languages a Go Live right now would actually speak, named as the
  /// operator reads them. Mirrors goLive's own choice exactly, because a
  /// checklist that predicts a different service than the transport starts is
  /// worse than no checklist.
  private configuredLanguages(): string[] {
    const enabled = this.settings.channelSlots.filter((slot) => slot.enabled);
    return [...new Set(enabled.map((slot) => geminiTargetName(slot.targetLanguage)))];
  }

  /// Audio-output state for Diagnostics: "running" when channel routing can
  /// actually play, "—" when routing isn't in use (whole-device playback).
  get outputState(): string {
    return this.router ? this.router.state : "—";
  }

  /// Result of the last "Test audio output" run, shown in Settings.
  audioTestResult: string | null = null;
  /// True while a test tone is in flight; the Settings button disables off
  /// this so a second click can't overlap tones and race the shared result.
  audioTestRunning = false;

  /// Pushes a known-good beep through the REAL output path (channel router or
  /// <audio> element, whichever the current config uses) and reports what
  /// happened on screen. Isolates "is audio reaching the interface at all?"
  /// from translation, the mic, and the engine — the fastest way to tell whether a
  /// silent service is an output problem or an upstream one.
  async testAudioOutput(): Promise<void> {
    if (this.audioTestRunning) return;
    this.audioTestRunning = true;
    try {
      await this.runAudioTest();
    } finally {
      this.audioTestRunning = false;
      this.emit();
    }
  }

  /// Does this configuration play through the router, and with what output
  /// assignments? Go Live and the audio test both ask here so the beep can
  /// never travel a different path than the service.
  private planRouting(): { usesRouter: boolean; specs: OutputSpec[] } {
    return planOutputRouting({
      slotOutputs: this.settings.channelSlots.filter((s) => s.enabled).map((s) => s.output),
      listenersEnabled: this.settings.listenersEnabled,
    });
  }

  private async runAudioTest(): Promise<void> {
    // Exactly the question Go Live asks, asked the same way: the beep must
    // travel the path the service will, or a green test means nothing.
    const { usesRouter, specs } = this.planRouting();
    const testSpec = specs[0]!;
    const deviceId = resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []).deviceId;
    const deviceLabel =
      this.devices?.outputs.find((d) => d.deviceId === deviceId)?.label ?? "system default";
    const tone = makeToneWav();

    this.audioTestResult = "testing…";
    this.emit();

    if (usesRouter) {
      const router = new OutputRouter();
      const problems: string[] = [];
      router.onError = (message) => problems.push(message);
      await router.init(deviceId, this.outputChannelCount, specs);
      router.enqueue(tone, testSpec);
      // The full beep plus headroom for decode/scheduling, so close() can't
      // cut the tone short.
      await new Promise((resolve) => setTimeout(resolve, TEST_TONE_SECONDS * 1000 + 900));
      const state = router.state;
      router.close();
      this.audioTestResult =
        problems.length > 0
          ? `✗ ${problems.join("; ")}`
          : state === "running"
            ? `✓ Beep sent to ${deviceLabel}, ${describeOutputSpec(testSpec)} (router). If you heard nothing, the channel or wiring is wrong — try "Whole device".`
            : `✗ audio context is ${state} — the browser blocked audio output.`;
    } else {
      const el = this.audioElement;
      if (!el) {
        this.audioTestResult = "✗ no audio element";
        this.emit();
        return;
      }
      try {
        if (deviceId && "setSinkId" in el) {
          await (el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId);
        }
        el.srcObject = null;
        el.src = URL.createObjectURL(new Blob([tone], { type: "audio/wav" }));
        el.volume = this.volume;
        await el.play();
        this.audioTestResult = `✓ Beep sent to ${deviceLabel} (whole device). If you heard nothing, check the device choice and its physical output.`;
      } catch (e) {
        this.audioTestResult = `✗ playback blocked: ${String(e)}`;
      }
    }
    this.errorLog.record(this.now(), "device", `audio test: ${this.audioTestResult}`);
    this.emit();
  }

  constructor(deps: StoreDeps) {
    this.settings = deps.settings;
    this.account = deps.account ?? new Account({ storage: deps.settings.storage });
    this.account.onChange = () => this.emit();
    this.audioElement = deps.audioElement;
    this.now = deps.now ?? (() => Date.now());
    this.volume = deps.settings.defaultVolume;
    this.requestedScreen = initialScreen(this.canOperate);
    this.createChannel = deps.createChannel ?? ((slot, onChange) => this.buildChannel(slot, onChange));
  }

  subscribe(fn: () => void): void {
    this.subscribers.add(fn);
  }

  emit(): void {
    // Any store change may have been a settings change, so this is where the
    // church's copy is kept in step. Debounced and diffed inside the account,
    // so an idle console never writes and a dragged fader writes once.
    this.account.scheduleSync();
    for (const fn of this.subscribers) fn();
  }

  /// Where the operator asked to be. What they actually get is `screen`, which
  /// re-applies the guard on every read — so deleting the last credential in
  /// Settings drops the console back to Setup instead of leaving a Live screen
  /// standing that can no longer go live.
  private requestedScreen: ScreenId;

  get screen(): ScreenId {
    return resolveScreen(this.requestedScreen, this.canOperate);
  }

  navigate(screen: ScreenId): void {
    this.requestedScreen = screen;
    this.emit();
  }

  // MARK: - Devices

  async loadDevices(): Promise<void> {
    this.deviceError = null;
    try {
      this.devices = await primeAndEnumerate();
    } catch {
      this.devices = null;
      this.deviceError =
        "Microphone access is required to list audio devices. Allow it in the browser prompt (or the address-bar mic icon) and retry.";
      this.errorLog.record(this.now(), "device", "device access denied");
    }
    this.emit();
    if (this.devices) {
      this.upgradeAliasSelections();
      await this.refreshChannelCount();
      void this.startPreview();
    }
  }

  /// A selection saved back when Chromium's `default`/`communications`
  /// pseudo-devices were offered now names something no picker lists, which
  /// would read as "your interface is unplugged". Point it at the hardware the
  /// alias currently stands for instead, once, and say so in the event log —
  /// silently rewriting an operator's output choice is not something to do
  /// without a trace.
  private upgradeAliasSelections(): void {
    for (const key of ["inputDeviceId", "outputDeviceId"] as const) {
      const saved = this.settings[key];
      if (saved === null || !isAliasDeviceId(saved)) continue;
      const input = key === "inputDeviceId";
      const real = (input ? this.devices?.aliases.inputs : this.devices?.aliases.outputs)?.[saved];
      const list = input ? this.devices?.inputs : this.devices?.outputs;
      const label = list?.find((d) => d.deviceId === real)?.label ?? real ?? "system default";
      this.settings[key] = real ?? null;
      this.errorLog.record(
        this.now(),
        "device",
        `${key === "inputDeviceId" ? "input" : "output"} was set to a Windows default-role alias — now set to ${label}`,
      );
    }
  }

  /// Called from Settings when the operator picks a different input device.
  /// The channel choice resets (channels are device-specific) and the count
  /// is re-probed so the picker reflects the new device.
  async setInputDevice(deviceId: string | null): Promise<void> {
    this.settings.inputDeviceId = deviceId;
    this.settings.inputChannel = null;
    // Evidence belongs to the device that produced it.
    this.inputPeakDbfs = null;
    await this.refreshChannelCount();
    await this.startPreview();
    this.emit();
  }

  setInputChannel(index: number | null): void {
    this.settings.inputChannel = index;
    // A different channel of the same interface is a different signal path.
    this.inputPeakDbfs = null;
    void this.startPreview();
    this.emit();
  }

  /// Called from Settings when the operator picks a different output device —
  /// re-probes how many channels it exposes so the per-feed output picker
  /// (mono channel vs stereo pair) matches the new device.
  async setOutputDevice(deviceId: string | null): Promise<void> {
    this.settings.outputDeviceId = deviceId;
    await this.refreshChannelCount();
    this.emit();
  }

  private async refreshChannelCount(): Promise<void> {
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    this.inputChannelCount = await probeChannelCount(input.deviceId);
    const output = resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []);
    this.outputChannelCount = await probeOutputChannelCount(output.deviceId, (message) =>
      this.errorLog.record(this.now(), "device", message),
    );
  }

  async startPreview(): Promise<void> {
    if (this.channel) return; // live capture owns the device
    this.stopPreview();
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    try {
      const raw = await navigator.mediaDevices.getUserMedia(
        await captureConstraintsFor(input.deviceId, this.inputChannelCount),
      );
      this.previewRaw = raw;
      this.previewExtract = extractInputChannel(raw, this.settings.inputChannel, (message) => {
        this.errorLog.record(this.now(), "device", `input: ${message}`);
      });
      this.inputStream = this.previewExtract.stream;
      this.emit();
    } catch {
      /* preview is best-effort; Go Live surfaces real capture failures */
    }
  }

  stopPreview(): void {
    if (this.channel) return;
    this.previewExtract?.close();
    this.previewExtract = null;
    for (const track of this.previewRaw?.getTracks() ?? []) track.stop();
    this.previewRaw = null;
    this.inputStream = null;
  }

  // MARK: - Session lifecycle

  goLive(): void {
    // A credential, not the passphrase specifically: a church running on its
    // own OpenAI or Gemini key never needs ours, and holding them at this line
    // was what made bring-your-own-billing unreachable for a new church.
    if (!this.canOperate || this.channels.length > 0) return;
    // Written down at the moment it matters. The console has always known this
    // and never said it: the operator who goes live into a closed gate reads
    // the log afterwards, and it used to hold no trace of the one fact that
    // explained the silence.
    const risk = this.inputSilenceRisk;
    if (risk !== null) this.errorLog.record(this.now(), "device", `input: ${risk}`);
    this.stopPreview();
    this.lastLoggedStateKind = null;
    this.lastLoggedError = null;
    this.lastLoggedBleed = null;

    // One WebSocket session per feed: the API takes exactly one target language
    // per session, so N languages is N sessions, each on its own output channel.
    // Slot 0 is always enabled, so this is never empty.
    const slots = this.settings.channelSlots.filter((s) => s.enabled);
    // The router is the playback path whenever a feed names a channel, and also
    // whenever listener streaming is on — the phone feeds are taps off its
    // graph, and a whole-device <audio> path has nothing to tap (the reason
    // phones connected and heard silence at church, 2026-08-09).
    const { usesRouter: needsRouter, specs } = this.planRouting();
    if (needsRouter) {
      const router = new OutputRouter();
      // Playback problems land in the Diagnostics event log instead of being
      // silence with no explanation.
      router.onError = (message) => {
        this.errorLog.record(this.now(), "error", `output: ${message}`);
        this.emit();
      };
      this.router = router;
      // Not awaited: the graph is built synchronously inside the click, and
      // utterances queue until the sink selection settles.
      // `specs` are the assignments this session will really use, so the
      // router only builds the discrete multi-channel graph when a feed named
      // a channel — building it for an all-whole-device session silences it.
      void router.init(
        resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []).deviceId,
        this.outputChannelCount,
        specs,
      );
    }

    this.channels = slots.map((slot) => this.createChannel(slot, () => this.onChannelChange()));

    for (const channel of this.channels) channel.setVolume(this.volume);
    this.liveSinceMs = this.now();
    for (const channel of this.channels) channel.start();
    if (this.settings.listenersEnabled) this.startListeners();
    this.emit();
  }

  /// Room code phones join with, or null when listener streaming is off.
  get listenerRoom(): string | null {
    return this.broadcast?.room ?? null;
  }

  get listenerCount(): number {
    return this.broadcast?.listenerCount ?? 0;
  }

  /// The languages currently on air, paired with a stream carrying each one.
  /// Asked of the channels themselves — every engine provides its own tap
  /// (router channel, remote-stream tap, or playback-graph tap), so the
  /// feature no longer depends on which engine happens to be selected: that
  /// dependence is why phones connected and heard silence at church
  /// (2026-08-09). Resolved per join so a feed that becomes ready mid-service
  /// is picked up without a restart. (Public: it is the broadcast's feed
  /// resolver, and tests exercise it directly.)
  async listenerFeeds(): Promise<ListenerFeed[]> {
    const feeds: ListenerFeed[] = [];
    for (const channel of this.channels) {
      const stream = (await channel.listenerStream?.()) ?? null;
      if (stream) feeds.push({ language: channel.targetLanguage, stream });
    }
    return feeds;
  }

  /// The languages a phone can ask this console for, named as a congregant
  /// reads them. Known from the configured slots, so it is answerable the
  /// instant the room opens — before any engine has connected or spoken, and
  /// without touching a playback graph. (Public for the same reason as
  /// listenerFeeds: the broadcast asks for it, and tests exercise it.)
  listenerLanguages(): RoomFeed[] {
    const seen = new Set<string>();
    const languages: RoomFeed[] = [];
    for (const channel of this.channels) {
      const code = channel.targetLanguage;
      // Two slots set to the same language would otherwise offer a congregant
      // the same choice twice; they still get their own feed, and the join
      // falls to the first, which is what picking either would have done.
      if (seen.has(code)) continue;
      seen.add(code);
      languages.push({ code, name: geminiTargetName(code) });
    }
    return languages;
  }

  /// Captions for one language, for a phone reading instead of listening.
  /// Empty when no feed is on air in that language — the phone says so rather
  /// than showing a blank pane it cannot explain.
  listenerCaptions(language: string): CaptionLine[] {
    const channel = this.channels.find((c) => c.targetLanguage === language);
    return channel?.captions.lines ?? [];
  }

  startListeners(): void {
    if (this.broadcast) return;
    if (this.channels.length === 0) {
      this.errorLog.record(
        this.now(),
        "error",
        "listeners: not live — go live with listener streaming enabled",
      );
      this.emit();
      return;
    }
    this.broadcast = new ListenerBroadcast({
      signal: new SignalClient(),
      feeds: () => this.listenerFeeds(),
      languages: () => this.listenerLanguages(),
      captions: (language) => this.listenerCaptions(language),
      onChange: () => this.emit(),
      onError: (message) => {
        this.errorLog.record(this.now(), "error", `listeners: ${message}`);
        this.emit();
      },
    });
    const room = this.broadcast.start(this.settings.fixedRoomCode);
    this.errorLog.record(this.now(), "state", `listeners: room ${room} open`);
    this.emit();
  }

  stopListeners(): void {
    if (!this.broadcast) return;
    this.broadcast.stop();
    this.broadcast = null;
    this.errorLog.record(this.now(), "state", "listeners: room closed");
    this.emit();
  }

  /// The one place a feed is constructed.
  ///
  /// There were two until 2026-08-20 — this one, and a near-duplicate inside the
  /// constructor for the single-feed path — because the OpenAI engine could only
  /// ever run one language and took a different route to playback. Gemini takes
  /// one target language per socket, so N languages is N sessions, and slot 0 is
  /// always enabled: every session is a slot, and there is no second shape to
  /// keep in step.
  private buildChannel(slot: ChannelSlot, onChange: () => void): ChannelHandle {
    const channel = new GeminiChannel({
      targetLanguage: slot.targetLanguage,
      apiKey: () => this.settings.geminiKeys.active(),
      inputDeviceId: resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []).deviceId,
      inputChannel: this.settings.inputChannel,
      inputChannelCount: this.inputChannelCount,
      outputDeviceId: resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []).deviceId,
      onLocalStream: (stream) => {
        this.inputStream = stream;
        this.emit();
      },
      getNoiseFloorDb: () => this.settings.inputFloorDb,
      onGate: (gate) => this.registerGate(gate),
      ...(this.router ? { router: this.router, output: parseOutputSpec(slot.output) } : {}),
      label: geminiTargetName(slot.targetLanguage),
      glossary: this.settings.geminiGlossary,
      interpreterInRoom: this.settings.interpreterInRoom,
      onDiag: (message) => {
        this.errorLog.record(this.now(), "state", message);
        this.emit();
      },
    });
    channel.onChange = onChange;
    return channel;
  }


  stopLive(): void {
    // Instantaneous by design: silence the sink synchronously so the operator
    // never hears translated audio play on after Stop, independent of the
    // WebRTC peer.close() that channel.stop() kicks off.
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.srcObject = null;
    }
    // Before the router and tap close: the listener feeds hang off their graphs.
    this.broadcast?.stop();
    this.broadcast = null;
    for (const channel of this.channels) channel.stop();
    this.channels = [];
    this.gates.clear(); // each channel closed its own gate in stop()
    this.router?.close();
    this.router = null;
    this.liveSinceMs = null;
    this.inputStream = null;
    this.emit();
    void this.startPreview();
  }

  toggleHold(): void {
    // Hold applies to every running feed — the operator is muting the room.
    for (const channel of this.channels) channel.toggleHold();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    this.settings.defaultVolume = this.volume;
    for (const channel of this.channels) channel.setVolume(this.volume);
    // Phones follow the operator's volume: the listener taps sit after the
    // feed gain on the router graph.
  }

  /// Move the input gate floor (null = off): persisted, and applied to every
  /// running capture path immediately — the operator adjusts this DURING a
  /// service, watching the meter.
  setInputFloorDb(db: number | null): void {
    this.settings.inputFloorDb = db;
    for (const gate of this.gates) {
      if (gate.closed) this.gates.delete(gate);
      else gate.setFloorDb(db);
    }
    this.emit();
  }

  /// A capture path built a gate (session start, engine rotation, reconnect).
  /// Re-apply the CURRENT floor before tracking it: the gate was constructed
  /// from a floor read moments ago, and the slider may have moved in between.
  private registerGate(gate: NoiseGate): void {
    gate.setFloorDb(this.settings.inputFloorDb);
    this.gates.add(gate);
  }

  private onChannelChange(): void {
    const channel = this.channel;
    if (channel) {
      if (channel.state.kind !== this.lastLoggedStateKind) {
        this.lastLoggedStateKind = channel.state.kind;
        this.errorLog.record(this.now(), "state", this.describeState(channel.state));
      }
      if (channel.lastError && channel.lastError !== this.lastLoggedError) {
        this.lastLoggedError = channel.lastError;
        this.errorLog.record(this.now(), "error", channel.lastError);
      }
    }
    // Written down the moment the pattern establishes itself, so the service is
    // explained afterwards even if nobody was looking at the rail at the time.
    // Only on the RISE: the sentence carries a running count, and logging every
    // change of it would bury the log in one condition. `device`, like the
    // other input warnings, which is what prints it in caution amber.
    const bleed = this.interpreterBleed;
    if (bleed !== null && this.lastLoggedBleed === null) {
      this.errorLog.record(this.now(), "device", `input: ${bleed}`);
    }
    this.lastLoggedBleed = bleed;
    this.emit();
  }

  private describeState(state: TranslationState): string {
    return state.kind === "reconnecting" ? `reconnecting (attempt ${state.attempt})` : state.kind;
  }
}
