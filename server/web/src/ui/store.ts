import {
  captureConstraintsFor,
  isAliasDeviceId,
  primeAndEnumerate,
  probeChannelCount,
  resolveDevice,
  type AudioDeviceList,
} from "../channel/audioDevices";
import { extractInputChannel, type ExtractedInput } from "../channel/channelExtract";
import { ListenerBroadcast, roomHostSecret, type ListenerFeed } from "../channel/listenerBroadcast";
import { RemoteControl } from "../channel/remoteControl";
import { SignalClient, SignalError, type RoomFeed } from "../lib/signaling";
import { GeminiChannel, type IncludedGrant } from "../channel/geminiChannel";
import { OutputRouter } from "../channel/outputRouter";
import { defaultGeminiLiveModel, GEMINI_TARGETS, geminiTargetName, isGeminiTarget } from "../lib/geminiLive";
import { billingEnabled, CONTACT_EMAIL } from "../lib/site";
import { withinMs } from "../lib/timing";
import { feedViews, outputTelemetry, type FeedFacts } from "../lib/consoleView";
import {
  LOG_TAIL,
  type RemoteCommand,
  type RemoteFeed,
  type RemoteSetup,
  type RemoteSnapshot,
} from "../lib/remoteProtocol";
import {
  listenerMenu,
  ON_DEMAND_GRACE_MS,
  ON_DEMAND_START_TIMEOUT_MS,
  pickEviction,
  sweepOnDemand,
  type OnDemandFeedState,
} from "../lib/onDemand";
import {
  ALL_OUTPUTS,
  distinctOutputs,
  encodeOutputSpec,
  formatOutputSpec,
  outputChannelOptions,
  type OutputSpec,
  parseOutputSpec,
  planOutputRouting,
  probeOutputChannelCount,
  toneTargetOptions,
  toneTargets,
  type ToneTarget,
  WHOLE_DEVICE,
} from "../lib/outputChannels";
import { makeToneWav, TEST_TONE_SECONDS } from "../lib/testTone";
import { dbToGain, faderToGain, HOUSE_TRIM_DB } from "../lib/audioMath";

/// The output test's refusal at mute. Named, so Setup can tell it from a
/// device that failed and send the operator to the fader, not the wiring.
const MUTED_TEST_RESULT = "✗ the volume fader is at mute — raise it and test again.";
import type { NoiseGate } from "../lib/noiseGate";
import type { CaptionBuffer, CaptionLine } from "../lib/captionBuffer";
import { Account } from "../lib/account";
import { KeySync } from "../lib/keySync";
import { Settings, type Feed } from "../lib/settings";
import { machineFacts, recommendedSessions } from "../lib/machine";
import {
  canOperate,
  credentialFor,
  SPEECH_LEVEL_DBFS,
  type Credential,
  type IncludedTime,
  type SetupSnapshot,
} from "../lib/setup";
import {
  TRACE_BUCKETS,
  emptyTrace,
  noteActivity,
  traceBuckets,
  traceSpans,
  type ActivityTrace,
  type TraceSpan,
} from "../lib/activityTrace";
import {
  QUIET_BREAK_S,
  QUIET_SPEECH_S,
  isDead,
  isQuiet,
  isStalled,
  sessionHealth,
  type SessionHealth,
} from "../lib/consoleView";
import { InputProbe } from "../lib/inputProbe";
import type { TranslationState } from "../lib/stateMachine";
import { ErrorLog } from "./errorLog";
import { EventOutbox } from "../lib/eventOutbox";
import { appVersion } from "../lib/releaseNotes";
import {
  IndexedTranscripts,
  savedTranscripts,
  shareTranscripts,
  TranscriptRecorder,
  transcriptText,
  type TranscriptDb,
  type TranscriptRole,
  type TranscriptSession,
} from "../lib/transcripts";
import { initialScreen, resolveScreen, type ScreenId } from "./router";

/// The subset of TranslationChannel the store drives. Declared as an interface
/// so tests can substitute a hand-drivable fake with no peer connection.
export interface ChannelHandle {
  readonly state: TranslationState;
  readonly speakerLine?: CaptionLine | undefined;
  readonly captions: Pick<CaptionBuffer, "lines"> & Partial<Pick<CaptionBuffer, "history" | "sessionId">>;
  readonly lastError: string | null;
  readonly isActive: boolean;
  readonly sessionAgeS: number | null;
  /// Output telemetry: how much translated audio has actually been handed to
  /// an output, and when it last was. Optional only so a hand-rolled test fake
  /// without it keeps compiling; undefined renders as a dash, never as 0.
  readonly utterancesSpoken?: number;
  readonly lastUtteranceAtMs?: number | null;
  /// When the translated audio received so far will have finished PLAYING.
  /// Generated speech arrives faster than realtime, so the moment a chunk
  /// landed says little about when the room hears it; the rail's timeline
  /// draws a feed as speaking until this. Optional for the same reason.
  readonly speakingUntilMs?: number | null;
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
  /// Hang up and reconnect this one feed now, leaving the others alone.
  /// Optional so hand-rolled test fakes keep compiling; a feed without it
  /// gets no Restart control.
  /// Returns false when it declined (and said why in the log).
  restart?(): boolean | void;
  /// Whether a restart would do anything right now. Optional likewise; a feed
  /// without it is judged from its state.
  readonly canRestart?: boolean;
  /// Hold as an intent. Optional so hand-rolled test fakes keep compiling.
  setHold?(held: boolean): void;
  /// The hold that was asked for, whatever the socket is doing.
  readonly holdWanted?: boolean;
  /// When the slice of included time this feed is running on ends; null on
  /// the organization's own key. Optional for the same reason.
  readonly paidUntilMs?: number | null;
  /// Tell a feed nobody is listening to it: if it drops while unattended it
  /// stops instead of reconnecting. Optional for the same reason.
  setUnattended?(unattended: boolean): void;
  setVolume(volume: number): void;
  /// A stream carrying exactly what this feed plays, for listeners' phones —
  /// null when the feed can't provide one (yet). Optional so hand-rolled test
  /// fakes without a tap keep compiling; a missing method means no feed.
  listenerStream?(): Promise<MediaStream | null>;
}

export interface StoreDeps {
  /// Where kept transcripts live; the browser's own database when absent.
  transcriptDb?: TranscriptDb;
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
  createChannel?: (slot: Feed, onChange: () => void) => ChannelHandle;
  /// Builds a feed a phone asked for. Takes a bare language and no slot,
  /// because that is precisely what it has: no operator chose it, and it is
  /// routed nowhere in the building. Kept a separate dep rather than a flag on
  /// createChannel so that the configured path — the one carrying the service —
  /// is not touched at all by a congregant's request.
  createOnDemandChannel?: (language: string, onChange: () => void) => ChannelHandle;
  /// The signalling client the listener room talks through. Injected so a test
  /// that turns listeners on is not quietly POSTing to a server that is not
  /// there; the default is the deployment's own /api/signal.
  signal?: SignalClient;
  /// Builds the multi-channel playback graph. Injected for the same reason: a
  /// test host has no AudioContext, and the router's "output unavailable" is
  /// the console's honest report of that, not something a test should provoke.
  createRouter?: () => OutputRouter;
  /// How many live sessions this computer should run at once. Injected so a
  /// test does not depend on the machine it runs on; the default asks the
  /// browser (lib/machine.ts).
  sessionBudget?: () => number;
}

/// A fresh id for a session's stored log lines. `randomUUID` needs a secure
/// context, which the console always has (https, or localhost); the fallback
/// is for a test host without it.
function newSessionId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
}

/// App-level state that outlives any single screen. Crucially the channel and
/// the <audio> sink live here, not in a screen, so navigating between Live /
/// Settings / Diagnostics during a service never tears down translation.
/// How long a device change may hold the remote off before it is presumed stuck.
const DEVICE_SETTLE_MS = 10_000;
/// The most seconds of sound one slowed timer tick may stand for (see
/// sampleActivity). Under the quiet threshold on purpose.
const SLOW_TICK_WEIGHT_S = 10;

export class AppStore {
  readonly settings: Settings;
  readonly account: Account;
  /// The church's optional encrypted key backup. Lives beside the account
  /// because it needs the same session, but is deliberately its own object:
  /// what it moves is ciphertext this deployment cannot open, and the settings
  /// sync next door moves plaintext it can. Keeping the two apart is what
  /// stops a future settings key quietly becoming a stored secret.
  readonly keySync: KeySync;
  /// The first-run walkthrough, set by the app shell. Held here so a screen can
  /// offer to re-run it without reaching for the shell — and optional, because
  /// tests build a store with no UI around it at all.
  tour: { start(): void; readonly isRunning: boolean } | null = null;
  readonly errorLog = new ErrorLog();
  /// Every log line, held until the organization's account has it — the log
  /// above is 50 lines in this page's memory, and a reload empties it.
  readonly eventOutbox: EventOutbox;
  /// The transcript an operator may choose to keep, on this laptop only.
  readonly transcripts: TranscriptRecorder;
  private readonly transcriptDb: TranscriptDb;
  /// Whether an organization was signed in at the last account change, so
  /// the outbox is flushed when one arrives rather than on every change.
  private logSignedIn = false;
  /// Names the running session in the stored log; null between sessions.
  private logSessionId: string | null = null;
  /// The organization that pressed Go Live, held with the session id until
  /// End Session. Every line of a session is that organization's, whatever
  /// the account does meanwhile: a session that outlives its sign-in is still
  /// recorded (and sent once the account is back), and if somebody else signs
  /// in on this laptop while it runs, they are not handed the rest of it.
  private logSessionChurchId: string | null = null;
  /// Every running translation feed the operator configured: one per listed
  /// language, each on its own output. Empty when idle.
  channels: ChannelHandle[] = [];
  /// Feeds a phone asked for, by language. Deliberately NOT in `channels`:
  /// that array is the operator's configured feeds, and half the console reads
  /// it positionally against `liveFeeds` (output channels, feed tiles, the
  /// primary feed). Appending a congregant's language to it would
  /// quietly re-index the operator's own routing.
  ///
  /// Empty on every console where nobody asks for anything, which is the
  /// promise this feature ships under: a church that never uses it cannot tell
  /// it exists.
  readonly onDemand = new Map<
    string,
    {
      channel: ChannelHandle;
      idleSinceMs: number | null;
      /// The end of the slice this feed was running on when it emptied — how
      /// long it may run on with nobody listening. Fixed while it stays empty:
      /// a slice bought by a reconnect in that time must not extend it, or a
      /// feed nobody is on would buy its way through an outage, a slice at a
      /// time, for as long as the outage lasted. Null while somebody is on it.
      heldUntilMs?: number | null;
    }
  >();
  /// When empty held feeds were put out to make room (lib/onDemand.ts
  /// pickEviction). Cleared when the session ends.
  private evictionsMs: number[] = [];
  devices: AudioDeviceList | null = null;
  deviceError: string | null = null;
  /// Channels the selected input device exposes; drives the channel picker.
  inputChannelCount = 1;
  /// Output channels the selected output device exposes; drives the per-feed
  /// output picker (mono channel vs stereo pair).
  outputChannelCount = 2;
  volume = 1;
  liveSinceMs: number | null = null;
  /// The rail's shared clock (lib/activityTrace): when the speaker was audible
  /// above the gate, and when each feed was speaking. Sampled once a second
  /// while a session is open; emptied by Go Live and End Session.
  private speakerTrace: ActivityTrace = emptyTrace();
  private feedTraces = new Map<ChannelHandle, ActivityTrace>();
  /// The loudest input since the last sample — the meter reports every frame,
  /// the trace asks once a second.
  private inputWindowPeakDbfs: number | null = null;
  private speakerLastHeardMs: number | null = null;
  /// When the meter last reported at all. It stops while the console is behind
  /// another window, and a speaker nobody measured is not a quiet speaker.
  private speakerMeasuredMs: number | null = null;
  /// When each feed last BECAME live. Only the clock fallback reads it
  /// (FeedFacts.liveForS): a feed that has never spoken is judged from here
  /// when nothing is measuring the input. The unanswered counts do NOT start
  /// here — they carry across going live again.
  private feedLiveSinceMs = new Map<ChannelHandle, number>();
  /// What has gone unanswered since each feed last produced audio: seconds of
  /// sound on the input, and seconds in which its translated text advanced.
  ///
  /// Counted UP from the feed's last audio, not inside a window, and carried
  /// through reconnects. The first version counted inside the rail's
  /// three-minute trace, which made "two minutes of sound" mean "two thirds of
  /// the last three" — a slowly paced sermon never got there — and let a
  /// verdict fade when its evidence scrolled off. The second latched it but
  /// dropped the latch on every routine reconnect, so a dead feed went green
  /// every ten minutes. Audio clears it now, and a hold; a long silence on the
  /// input sets back progress toward red (see countUnanswered).
  private unanswered = new Map<
    ChannelHandle,
    {
      /// Where this feed's audio had reached when the count began.
      heardMs: number | null;
      /// Progress toward a verdict: what the thresholds are read against. A
      /// long silence on the input sets it back until red is reached, so the
      /// band prints it only for a red (lib/consoleView.sessionHealth).
      soundS: number;
      textS: number;
      /// Consecutive measured seconds with the input under the gate.
      stillS: number;
      /// The worst verdict written to the log for this silence.
      logged: "text" | "dead" | "quiet" | null;
    }
  >();
  private captionMarks = new Map<ChannelHandle, string>();
  /// The input, read off the audio graph so it is measured whichever screen
  /// is up and whether or not the window is visible (lib/inputProbe).
  private readonly inputProbe = new InputProbe();
  private lastCantHearLogMs = new Map<string, number>();
  /// When the clock last ticked, so a tick can be weighed by the time it
  /// stands for (see sampleActivity).
  private lastSampleMs: number | null = null;
  /// The current input MediaStream (preview while idle, live capture while
  /// running) so a screen's VU meter can attach without owning capture.
  inputStream: MediaStream | null = null;
  /// Loudest level the meter has reported since this input was selected. Setup
  /// reads it as proof the desk send is reaching the laptop; it resets with the
  /// device, because a peak measured on the interface says nothing about the
  /// laptop mic someone just switched to.
  inputPeakDbfs: number | null = null;
  /// The level the meter reported MOST RECENTLY, as opposed to the peak above.
  ///
  /// Written 60 times a second and deliberately not emitted on (see
  /// noteInputLevel): nothing on this console reads it, because the console's
  /// own meter draws straight from the audio graph. It exists for the paired
  /// remote, which has no audio graph to draw from and needs a number to send.
  /// Null until something has been measured — never 0, which on a meter is a
  /// real and very different reading from "no idea".
  private meterDbfs: number | null = null;
  private meterAt = -Infinity;
  get inputLevelDbfs(): number | null {
    if (!this.inputStream || this.now() - this.meterAt > 1500) return null;
    return this.meterDbfs;
  }

  private readonly audioElement: HTMLAudioElement | null;
  private readonly now: () => number;
  private readonly createChannel: (slot: Feed, onChange: () => void) => ChannelHandle;
  /// How many sessions this computer should run at once (lib/machine.ts).
  private readonly signal: SignalClient;
  private readonly createRouter: () => OutputRouter;
  private readonly sessionBudgetFn: () => number;
  private readonly createOnDemandChannel: (
    language: string,
    onChange: () => void,
  ) => ChannelHandle;
  private readonly subscribers = new Set<() => void>();
  /// What the event log last heard from each feed, so a change is logged once
  /// and per FEED. Keyed by channel rather than held as one pair of fields:
  /// with one pair, only slot 0 was ever compared, and a second language could
  /// fail — or come back — without a line in the log.
  private readonly lastLogged = new WeakMap<
    ChannelHandle,
    { kind: string | null; error: string | null }
  >();
  private lastLoggedBleed: string | null = null;
  /// Bumped by every preview start and stop; a capture that resolves for a
  /// stale value is stopped rather than kept. Two overlapping starts (an input
  /// device changed twice, or a device refresh racing a pick) used to both
  /// call getUserMedia and keep only the second stream — the first stayed
  /// open, mic indicator lit, for the rest of the session.
  private previewEpoch = 0;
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
  /// Live noise-gate handles, one per running capture path, so the Live
  /// screen's floor slider moves every feed's gate at once. Engine rotations
  /// add fresh handles; closed ones are dropped on the next adjustment.
  private readonly gates = new Set<NoiseGate>();
  /// The paired remote surface, when the church has turned it on. Additive in
  /// exactly the way listener streaming is: it reads state and hands commands
  /// back through applyRemoteCommand, and it runs whether or not a session is
  /// live — the first thing a remote has to be able to do is start one.
  private remote: RemoteControl | null = null;
  /// When a taken control room was last replaced, so that can only happen
  /// once a minute (see startRemote's onStopped).
  private remoteRemintedAtMs: number | null = null;

  /// The primary feed. Most UI (status pill, elapsed clock) reflects this one;
  /// kept as a getter so single-channel screens work unchanged.
  /// A session exists: Go Live was pressed and End Session has not been. True
  /// through reconnects and through a feed that has FAILED and is retrying —
  /// the operator still needs the Live screen for all of those.
  get sessionOpen(): boolean {
    return this.channels.length > 0;
  }

  get channel(): ChannelHandle | null {
    return this.channels[0] ?? null;
  }

  /// The state the status band shows: the WORST of the configured feeds, not
  /// the first. With two languages on air the band used to follow slot 0
  /// alone, so the second language could give up entirely while the one
  /// surface that has to land from across the booth kept saying ON AIR. A
  /// congregant's on-demand feed is not in this: it is nobody in the room,
  /// and its tile carries its own state.
  get worstState(): TranslationState {
    let worst: TranslationState = { kind: "idle" };
    for (const channel of this.channels) {
      if (STATE_SEVERITY[channel.state.kind] > STATE_SEVERITY[worst.kind]) worst = channel.state;
    }
    return worst;
  }

  /// Why the band is red, for the band itself: the first failed feed's error,
  /// named by language when there is more than one feed to tell apart.
  get bandError(): string | null {
    const failed = this.channels.find((c) => c.state.kind === "failed");
    if (!failed?.lastError) return null;
    return this.channels.length > 1
      ? `${geminiTargetName(failed.targetLanguage)}: ${failed.lastError}`
      : failed.lastError;
  }

  // MARK: - Readiness

  /// Whether this console can reach a translator at all — which now means one
  /// thing only: the church has selected its own provider key. The gate on Go
  /// Live and on navigation.
  get canOperate(): boolean {
    // A running session is proof enough. Included time is paid for up front,
    // so the balance can read zero while feeds are translating on what they
    // already took — and the Live screen, its band and End must not vanish
    // under the operator because of it (found in review, 2026-11-08).
    return this.channels.length > 0 || canOperate(this.credentialInputs);
  }

  /// Which account a session bills to, for anywhere the console reports it.
  get credential(): Credential {
    return credentialFor(this.credentialInputs);
  }

  /// The organization's included time, or null when it is not known (signed
  /// out, or the balance has not been read yet).
  get included(): IncludedTime | null {
    return this.credentialInputs.included;
  }

  private get credentialInputs() {
    const account = this.account.state;
    const church = account.kind === "signed-in" ? account.church : null;
    return {
      hasOwnKey: this.settings.geminiKeys.active() !== null,
      // Known once the account has read its balance; until then (or signed
      // out) there is no included time to offer.
      included:
        church && typeof church.translationSeconds === "number"
          ? {
              seconds: church.translationSeconds,
              // No trial to offer while billing is off: the server grants none
              // (api/gemini-token.ts), so promising one would only fail later.
              trialAvailable: billingEnabled() && church.trialGranted !== true,
            }
          : null,
    };
  }

  /// Included time for a feed: a one-session token from our server when the
  /// organization has no key of its own. Paid up front and never given back,
  /// so there is no release: see api/gemini-token.ts. The balance shown in
  /// Setup is re-read after each.
  private includedDeps(): { includedToken: () => Promise<IncludedGrant | null> } {
    const permanent = (message: string) => Object.assign(new Error(message), { permanent: true });
    // Not ours to fix, but the operator's — and fixable mid-service: the feed
    // reads FAILED and asks again every 30 s, so signing back in brings it
    // back without ending the session. Said as `permanent`, a feed that had
    // already failed stayed dead after the sign-in.
    const needsSignIn = (message: string) => Object.assign(new Error(message), { retryLater: true });
    return {
      includedToken: async () => {
        const auth = this.account.accessToken;
        if (!auth) throw needsSignIn("Signed out — sign in again to use included translation time");
        const response = await fetch("/api/gemini-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "issue",
            auth,
            // The model this feed will put in its setup message. The server
            // locks the token to it, and falls back to the deployment default
            // if it is not on the allowlist — so this must already be resolved.
            model: this.settings.geminiLiveModel ?? defaultGeminiLiveModel(),
          }),
          // A request that hangs would leave the feed "connecting" for good:
          // the channel's own watchdog is not armed until the socket is up.
          signal: AbortSignal.timeout(15_000),
        });
        void this.account.refreshIncluded();
        if (response.status === 401) {
          throw needsSignIn("The sign-in has expired — sign in again to use included translation time");
        }
        if (response.status === 402) {
          const error = ((await response.json().catch(() => ({}))) as { error?: string }).error;
          if (error === "trials_full") {
            throw permanent(
              "Today's free trials are taken — try again tomorrow, or add your organization's own key in Settings.",
            );
          }
          return null; // no time left
        }
        if (response.status === 503) {
          const error = ((await response.json().catch(() => ({}))) as { error?: string }).error;
          if (error === "trials_disabled") {
            throw permanent(
              billingEnabled()
                ? "Free trials are paused on this deployment — add your organization's own key in Settings."
                : "Translation runs on your organization's own Google AI key — add one in Settings.",
            );
          }
        }
        if (response.status === 501) {
          throw permanent(
            "Included translation is not set up on this deployment — add your organization's own key in Settings.",
          );
        }
        if (!response.ok) throw new Error(`included time unavailable (${response.status})`);
        const grant = (await response.json()) as Partial<IncludedGrant>;
        if (typeof grant.token !== "string") throw new Error("included time: malformed grant");
        return {
          token: grant.token,
          seconds: Number(grant.seconds) || 0,
          remaining: Number(grant.remaining) || 0,
        };
      },
    };
  }

  /// A screen's VU meter reporting what it just measured. Only the peak is
  /// kept: setup asks whether signal has EVER arrived, and a question about
  /// "ever" cannot be answered by the level in this animation frame.
  noteInputLevel(dbfs: number): void {
    // Recorded before the peak comparison below returns: the remote's meter
    // wants every reading, and the early return exists to avoid re-rendering
    // the CONSOLE, not to throw the measurement away.
    this.meterDbfs = dbfs;
    this.meterAt = this.now();
    if (this.inputWindowPeakDbfs === null || dbfs > this.inputWindowPeakDbfs) {
      this.inputWindowPeakDbfs = dbfs;
    }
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
    const untested = this.untestedOutputs();
    return {
      ...this.credentialInputs,
      languages: this.configuredLanguages(),
      devicesAvailable: this.devices !== null,
      inputDeviceLabel: label(this.settings.inputDeviceId, this.devices?.inputs),
      outputDeviceLabel: label(this.settings.outputDeviceId, this.devices?.outputs),
      inputHasSignal: (this.inputPeakDbfs ?? -Infinity) >= SPEECH_LEVEL_DBFS,
      inputPeakDbfs: this.inputPeakDbfs,
      // A pass is every output the service will use, not the last one
      // beeped: with two feeds on two channels, a tone on one says nothing
      // about the other's cable.
      outputTest:
        result === "testing…"
          ? null
          : result === MUTED_TEST_RESULT
            ? "muted"
            : result?.startsWith("✗")
              ? "fail"
              : untested.length === 0
                ? "pass"
                : null,
      untestedOutputs: untested.length < this.plannedOutputs().length ? untested.map(formatOutputSpec) : [],
      fixedRoomCode: this.settings.fixedRoomCode,
    };
  }

  /// The languages a Go Live right now would actually speak, named as the
  /// operator reads them. Mirrors goLive's own choice exactly, because a
  /// checklist that predicts a different service than the transport starts is
  /// worse than no checklist.
  private configuredLanguages(): string[] {
    return [...new Set(this.settings.feeds.map((feed) => geminiTargetName(feed.targetLanguage)))];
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
  /// Where the next test tone goes: ALL_OUTPUTS, or one feed's output.
  /// Session state, not a setting — it picks this check, not the service.
  audioTestTarget: string = ALL_OUTPUTS;
  /// Outputs a tone has reached without error, keyed by device and output so
  /// moving a feed to another channel, or the console to another interface,
  /// un-ticks Setup's "sound out" instead of carrying an old pass across.
  private readonly audioTestPassed = new Set<string>();

  /// The picker's choices: all outputs, then each one by its feeds' languages.
  /// Empty when every feed shares one output and there is nothing to choose.
  get audioTestTargets(): ToneTarget[] {
    return toneTargetOptions(
      this.settings.feeds.map((feed) => ({ name: geminiTargetName(feed.targetLanguage), output: feed.output })),
    );
  }

  setAudioTestTarget(value: string): void {
    this.audioTestTarget = value;
    this.emit();
  }

  private outputDeviceId(): string | null {
    return resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []).deviceId;
  }

  private toneKey(deviceId: string | null, output: string): string {
    return `${deviceId ?? ""}|${output}`;
  }

  /// The outputs a Go Live right now would play to, once each.
  private plannedOutputs(): string[] {
    return distinctOutputs(this.planRouting().specs.map(encodeOutputSpec));
  }

  private untestedOutputs(): string[] {
    const deviceId = this.outputDeviceId();
    return this.plannedOutputs().filter((o) => !this.audioTestPassed.has(this.toneKey(deviceId, o)));
  }

  /// Pushes a known-good beep through the REAL output path (channel router or
  /// <audio> element, whichever the current config uses) and reports what
  /// happened on screen. Isolates "is audio reaching the interface at all?"
  /// from translation, the mic, and the engine — the fastest way to tell whether a
  /// silent service is an output problem or an upstream one.
  async testAudioOutput(): Promise<void> {
    if (this.audioTestRunning) return;
    // A setup control, kept off the live path: the beep goes down the very
    // channels the congregation's headsets are on. Settings disables the
    // button while live; this is the guard behind the button.
    if (this.channels.length > 0) {
      this.audioTestResult = "✗ not while live — end the session first";
      this.emit();
      return;
    }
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
      slotOutputs: this.settings.feeds.map((feed) => feed.output),
      phonesWereSwitchedOn: this.settings.phonesWereSwitchedOn,
    });
  }

  private async runAudioTest(): Promise<void> {
    // Exactly the question Go Live asks, asked the same way: the beep must
    // travel the path the service will, or a green test means nothing.
    const { usesRouter, specs } = this.planRouting();
    // Every feed's output, or the one the operator picked. This used to be
    // specs[0] alone, so a second feed's channel was never beeped and a
    // church with two languages could only ever test the first.
    const targets = toneTargets(specs.map(encodeOutputSpec), this.audioTestTarget);
    const deviceId = this.outputDeviceId();
    // Taken now, not after the beep: the operator may pick another device
    // while it plays, and the verdict belongs to the device that was tested.
    const keys = targets.map((target) => this.toneKey(deviceId, target));
    const deviceLabel =
      this.devices?.outputs.find((d) => d.deviceId === deviceId)?.label ?? "system default";
    const tone = makeToneWav();

    // The beep follows the volume fader, so at mute it plays nothing — say so,
    // rather than pass and send the operator off to check the wiring.
    if (this.volume <= 0) {
      this.audioTestResult = MUTED_TEST_RESULT;
      for (const key of keys) this.audioTestPassed.delete(key);
      this.emit();
      return;
    }

    this.audioTestResult = "testing…";
    this.emit();

    if (usesRouter) {
      const router = this.createRouter();
      // At the operator's fader, so the beep lands where the service will.
      router.setVolume(this.volume);
      const problems: string[] = [];
      router.onError = (message) => problems.push(message);
      // "scheduled …" lines are the router saying the beep is on its way, not
      // a fault. Counting them as problems failed every routed test on real
      // hardware; they go to the log, where the live path puts them too.
      router.onDiagnostic = (message) =>
        this.errorLog.record(this.now(), "device", `audio test: ${message}`);
      await router.init(deviceId, this.outputChannelCount, specs);
      // Every target at once. It used to be one output at a time, so that a
      // dead second channel could not hide inside one combined beep — but the
      // church's tech team asked for the opposite (2026-10-28): with
      // several headset transmitters on the desk, "All outputs" should light
      // them all together, and the picker's single-output choices already do
      // the one-channel-at-a-time check. Each target is its own router queue,
      // so the beeps are scheduled side by side on the context clock. The wait
      // is one beep plus headroom for decode/scheduling, so close() can't cut
      // it short.
      for (const target of targets) router.enqueue(tone, parseOutputSpec(target));
      await new Promise((resolve) => setTimeout(resolve, TEST_TONE_SECONDS * 1000 + 900));
      const state = router.state;
      router.close();
      const where = targets.map(formatOutputSpec).join(" and ");
      this.audioTestResult =
        problems.length > 0
          ? `✗ ${problems.join("; ")}`
          : state === "running"
            ? `✓ Beep sent to ${deviceLabel}, ${where} (router). If you heard nothing, the channel or wiring is wrong — try "Whole device".`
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
        // The same gain the service gets on this path (GeminiChannel's fader
        // and house trim), so desk gain set from the beep is right for the
        // translation too. Both factors are ≤ 1, as el.volume requires.
        el.volume = faderToGain(this.volume) * dbToGain(HOUSE_TRIM_DB);
        await el.play();
        this.audioTestResult = `✓ Beep sent to ${deviceLabel} (whole device). If you heard nothing, check the device choice and its physical output.`;
      } catch (e) {
        this.audioTestResult = `✗ playback blocked: ${String(e)}`;
      }
    }
    for (const key of keys) {
      if (this.audioTestResult.startsWith("✓")) this.audioTestPassed.add(key);
      else this.audioTestPassed.delete(key);
    }
    this.errorLog.record(this.now(), "device", `audio test: ${this.audioTestResult}`);
    this.emit();
  }

  constructor(deps: StoreDeps) {
    this.settings = deps.settings;
    this.account = deps.account ?? new Account({ storage: deps.settings.storage });
    this.keySync = new KeySync(deps.settings.geminiKeys, this.account, () => this.emit());
    this.account.onChange = () => {
      // Signing in asks whether this church has a backup; signing out drops the
      // passphrase with the session and leaves the keys in the browser.
      if (this.account.state.kind === "signed-in") void this.keySync.refresh();
      else this.keySync.forget();
      // The moment an organization is signed in is the moment lines held for
      // it can go: from a session that ran signed out, or from last Sunday on
      // a network that never came back.
      const signedIn = this.account.state.kind === "signed-in";
      if (signedIn && !this.logSignedIn) void this.eventOutbox.flush();
      this.followAccountForSharing();
      this.logSignedIn = signedIn;
      // Signing in may have brought the church's saved volume into storage.
      // Adopted only while idle — a token refresh mid-service must not move
      // the level under the room; Go Live re-reads it anyway.
      if (this.channels.length === 0) this.volume = this.settings.defaultVolume;
      this.followAccountForRemote();
      this.emit();
    };
    // Any later pull too (token refresh, a lost write race): what the faders
    // show and the test beep plays must be what Go Live will use.
    this.account.onRemoteApplied = () => {
      if (this.channels.length === 0) this.volume = this.settings.defaultVolume;
      this.emit();
    };
    this.audioElement = deps.audioElement;
    this.now = deps.now ?? (() => Date.now());
    this.eventOutbox = new EventOutbox({
      storage: deps.settings.storage,
      churchId: () => this.signedInChurchId,
      upload: (churchId, batch) => this.account.storeEvents(churchId, batch),
      now: this.now,
    });
    this.transcriptDb = deps.transcriptDb ?? new IndexedTranscripts();
    this.transcripts = new TranscriptRecorder(this.transcriptDb, this.now);
    this.transcripts.onProblem = (message) => {
      this.errorLog.record(this.now(), "error", message);
      this.emit();
    };
    this.errorLog.onRecord = (entry) => {
      // In a session, the organization that started it. Outside one, whoever
      // is signed in now — and signed out, nobody: a line written at the
      // sign-in door is not the last organization's, because the next person
      // to sign in on this laptop may be from somewhere else.
      const churchId =
        this.logSessionId !== null ? this.logSessionChurchId : this.signedInChurchId;
      this.eventOutbox.add(churchId, { ...entry, sessionId: this.logSessionId });
    };
    this.volume = deps.settings.defaultVolume;
    this.requestedScreen = initialScreen(this.canOperate);
    this.createChannel = deps.createChannel ?? ((slot, onChange) => this.buildChannel(slot, onChange));
    this.createOnDemandChannel =
      deps.createOnDemandChannel ??
      ((language, onChange) => this.buildOnDemandChannel(language, onChange));
    this.signal = deps.signal ?? new SignalClient(undefined, undefined, () => this.account.accessToken);
    this.createRouter = deps.createRouter ?? (() => new OutputRouter());
    this.sessionBudgetFn = deps.sessionBudget ?? (() => recommendedSessions(machineFacts()));
  }

  /// How many live sessions this computer should run at once: advice for the
  /// desk's languages (Settings warns past it), and the ceiling for the ones
  /// phones start (onDemandLimit).
  get sessionBudget(): number {
    return this.sessionBudgetFn();
  }

  private get signedInChurchId(): string | null {
    return this.account.state.kind === "signed-in" ? this.account.state.church.id : null;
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

  /// Device changes still listing devices or re-counting channels. Until they
  /// finish, the channel counts belong to the PREVIOUS device, so a remote may
  /// neither pick a channel nor go live against them (devicesSettling).
  private deviceWork = 0;
  private deviceWorkDeadline = 0;

  /// Never for good: a wedged driver or an unanswered microphone prompt can
  /// leave a probe pending, and that must not lock the remote out of Setup.
  private get devicesSettling(): boolean {
    return this.deviceWork > 0 && Date.now() < this.deviceWorkDeadline;
  }

  private async whileSettling(work: () => Promise<void>): Promise<void> {
    this.deviceWork += 1;
    this.deviceWorkDeadline = Date.now() + DEVICE_SETTLE_MS;
    try {
      await work();
    } finally {
      this.deviceWork -= 1;
    }
  }

  loadDevices(): Promise<void> {
    return this.whileSettling(() => this.listDevices());
  }

  private async listDevices(): Promise<void> {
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
  setInputDevice(deviceId: string | null): Promise<void> {
    return this.whileSettling(async () => {
      this.settings.inputDeviceId = deviceId;
      this.settings.inputChannel = null;
      // Evidence belongs to the device that produced it.
      this.inputPeakDbfs = null;
      await this.refreshChannelCount();
      await this.startPreview();
      this.emit();
    });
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
  setOutputDevice(deviceId: string | null): Promise<void> {
    return this.whileSettling(async () => {
      this.settings.outputDeviceId = deviceId;
      await this.refreshChannelCount();
      this.emit();
    });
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
    const epoch = this.previewEpoch;
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    try {
      const raw = await navigator.mediaDevices.getUserMedia(
        await captureConstraintsFor(input.deviceId, this.inputChannelCount),
      );
      // Superseded while the browser was asking: by another preview, or by Go
      // Live, whose own capture now owns the device and the meter.
      if (epoch !== this.previewEpoch || this.channel) {
        for (const track of raw.getTracks()) track.stop();
        return;
      }
      this.previewRaw = raw;
      this.previewExtract = extractInputChannel(
        raw,
        this.settings.inputChannel,
        (message) => this.errorLog.record(this.now(), "device", `input: ${message}`),
        this.inputChannelCount,
      );
      this.inputStream = this.previewExtract.stream;
      this.emit();
    } catch {
      /* preview is best-effort; Go Live surfaces real capture failures */
    }
  }

  stopPreview(): void {
    this.previewEpoch += 1; // cancels a preview still waiting on getUserMedia
    if (this.channel) return;
    this.previewExtract?.close();
    this.previewExtract = null;
    for (const track of this.previewRaw?.getTracks() ?? []) track.stop();
    this.previewRaw = null;
    this.inputStream = null;
    this.meterDbfs = null;
  }

  // MARK: - Session lifecycle

  goLive(): void {
    // canOperate is "has a key", nothing more: the console has run on the
    // church's own key alone since 2026-08-19, and this line must never grow a
    // second condition a new church cannot meet.
    if (!this.canOperate || this.channels.length > 0) return;
    // Before the first line this press writes, so the stored log files every
    // one of them under the session they explain.
    this.logSessionId = newSessionId();
    this.logSessionChurchId = this.signedInChurchId;
    // Written down at the moment it matters. The console has always known this
    // and never said it: the operator who goes live into a closed gate reads
    // the log afterwards, and it used to hold no trace of the one fact that
    // explained the silence.
    const risk = this.inputSilenceRisk;
    if (risk !== null) this.errorLog.record(this.now(), "device", `input: ${risk}`);
    this.stopPreview();
    this.lastLoggedBleed = null;

    // One WebSocket session per feed: the API takes exactly one target language
    // per session, so N languages is N sessions, each on its own output channel.
    const enabled = this.settings.feeds;
    // A slot whose language this build cannot speak (a synced row from a newer
    // build, say) is left out and named, rather than started and refused by
    // the engine in front of the congregation — and rather than silently
    // rewritten to a default, which Settings used to do and which synced the
    // rewrite back to the laptop that could speak it.
    const slots = enabled.filter((s) => isGeminiTarget(s.targetLanguage));
    for (const s of enabled) {
      if (isGeminiTarget(s.targetLanguage)) continue;
      this.errorLog.record(
        this.now(),
        "error",
        `feed skipped: "${s.targetLanguage}" is not a language this build speaks — choose another in Settings`,
      );
    }
    if (slots.length === 0) {
      // Said, not swallowed: a Go Live that starts nothing must leave a line
      // explaining why, on the desk and on a paired remote.
      if (enabled.length === 0) {
        this.errorLog.record(
          this.now(),
          "error",
          "nothing to start: no languages are listed — add one in Settings → Languages",
        );
      }
      this.logSessionId = null;
      this.logSessionChurchId = null;
      this.emit();
      return;
    }
    // The stored log's own heading: read weeks later, by someone who was not
    // there, it has to say what was started and on what.
    this.errorLog.record(
      this.now(),
      "state",
      `session started: ${[...new Set(slots.map((s) => geminiTargetName(s.targetLanguage)))].join(", ")} — ` +
        `${this.credential === "included" ? "included time" : "own key"}, console ${appVersion() ?? "?"}`,
    );
    // Expired ones go now too: a console can stay open for months.
    void this.savedTranscripts().catch(() => {});
    if (this.savesTranscripts) {
      this.transcripts.begin(
        this.logSessionId,
        this.logSessionChurchId,
        slots.map((s) => s.targetLanguage),
        this.sharingOffPending ? null : (this.sharingConsent ?? null),
      );
    }
    // The router is the playback path whenever a feed names a channel, or
    // there is more than one, or the church had switched phones on before they
    // became always-on (see planOutputRouting). A lone whole-device feed
    // otherwise plays through its own graph, which phones tap directly.
    const { usesRouter: needsRouter, specs } = this.planRouting();
    if (needsRouter) {
      const router = this.createRouter();
      // Playback problems land in the Diagnostics event log instead of being
      // silence with no explanation.
      router.onError = (message) => {
        this.errorLog.record(this.now(), "error", `output: ${message}`);
        this.emit();
      };
      // Same log line as before the split: a silent service is traced from
      // these, so the live path keeps them exactly where they were.
      router.onDiagnostic = router.onError;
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

    this.liveCaptionLines = this.settings.captionLineCount;
    this.liveRoomLanguages = this.settings.roomLanguages;
    // Kept beside the channels, index for index: the tiles and the route table
    // name each running feed's output from here, never from the list in
    // Settings, which may have skipped a language this build cannot speak.
    this.liveFeeds = slots;
    this.channels = slots.map((slot) => this.createChannel(slot, () => this.onChannelChange()));

    // Storage is the authority: every fader move writes it, and an account
    // pull (sign-in, token refresh, another laptop's edit) may have replaced
    // it since this store last looked.
    this.volume = this.settings.defaultVolume;
    for (const channel of this.channels) channel.setVolume(this.volume);
    this.liveSinceMs = this.now();
    this.resetActivity();
    for (const channel of this.channels) channel.start();
    // Phones are always on (2026-12-11): every session opens the room. A
    // "Close room" from the last session does not carry over.
    this.roomClosedThisSession = false;
    this.startListeners();
    this.emit();
  }

  /// The feeds the running session started, in the order of `channels`.
  private liveFeeds: Feed[] = [];

  /// The operator closed the phone room for this session, from the Live screen
  /// or a paired remote. Nothing is saved: the next Go Live opens it again.
  roomClosedThisSession = false;
  /// Refusals already written to the log on this page, so a console with no
  /// plan (or signed out) says so once rather than as an error at every Go
  /// Live.
  private readonly roomRefusalsLogged = new Set<string>();
  /// Why the server last refused to open the phone room, for the Live card;
  /// null once a room opens.
  phoneRoomRefused: string | null = null;

  /// "Close room": every phone off now, for the rest of this session only.
  closeRoom(): void {
    if (this.channels.length === 0) return;
    this.roomClosedThisSession = true;
    if (!this.broadcast) {
      this.emit();
      return;
    }
    this.stopListeners();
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
  ///
  /// Each feed is asked in parallel, and only a feed that could answer is
  /// asked at all. A slot that has failed, or is between sockets, has no
  /// stream to offer right now; waiting on it — as this once did, for twenty
  /// seconds, one slot after another — made every phone's join queue behind
  /// the broken language, and an on-demand join then spent its whole budget
  /// here before its own feed had even been started. The phone that asked for
  /// the missing language is told there is no feed and re-asks on its watch;
  /// the phone that asked for a healthy one is answered at once. A live slot
  /// whose tap still takes longer than a few seconds is treated the same way.
  async listenerFeeds(): Promise<ListenerFeed[]> {
    const resolved = await Promise.all(
      this.channels.map(async (channel) => {
        const kind = channel.state.kind;
        if (kind !== "live" && kind !== "holding" && kind !== "connecting") return null;
        try {
          const stream = await withinMs(
            channel.listenerStream?.() ?? Promise.resolve(null),
            LISTENER_FEED_WAIT_MS,
            null,
          );
          return stream ? { language: channel.targetLanguage, stream } : null;
        } catch (e) {
          // A tap that throws is a fault worth a line, not a silent "no feed".
          this.errorLog.record(
            this.now(),
            "error",
            `${geminiTargetName(channel.targetLanguage)}: listener tap failed: ${String(e)}`,
          );
          return null;
        }
      }),
    );
    return resolved.filter((feed): feed is ListenerFeed => feed !== null);
  }

  /// The languages a phone can ask this console for, named as a congregant
  /// reads them. Known from the configured slots, so it is answerable the
  /// instant the room opens — before any engine has connected or spoken, and
  /// without touching a playback graph. (Public for the same reason as
  /// listenerFeeds: the broadcast asks for it, and tests exercise it.)
  ///
  /// STILL SYNCHRONOUS, and this is the one thing about this method that must
  /// not change. It is called on the broadcast's poll loop; resolving a feed
  /// waits on the engine's socket, and awaiting that here would stop the
  /// console pulling offers, so nobody could join while an engine was
  /// connecting. Nothing below asks an engine anything — a language is known
  /// from the slot it was configured in, and an on-demand language is known
  /// from the map the moment its feed is registered.
  ///
  /// Since 2026-08-30 the list is a MENU rather than a manifest: the running
  /// feeds, plus every language this console would start on request while it
  /// has headroom under the operator's ceiling. The flag is what lets the phone
  /// say "starting your language" instead of "connecting", and the headroom
  /// check is what stops it offering a language the console would refuse.
  listenerLanguages(): RoomFeed[] {
    const seen = new Set<string>();
    const live: RoomFeed[] = [];
    // Configured slots first, so the languages the church actually chose head
    // the picker; the ones a visitor caused follow in the order they started.
    for (const channel of [...this.channels, ...this.onDemandChannels]) {
      const code = channel.targetLanguage;
      // Two slots set to the same language would otherwise offer a congregant
      // the same choice twice; they still get their own feed, and the join
      // falls to the first, which is what picking either would have done.
      if (seen.has(code)) continue;
      seen.add(code);
      live.push({ code, name: geminiTargetName(code) });
    }
    return listenerMenu({
      live,
      speakable: GEMINI_TARGETS,
      headroom: this.onDemandHeadroom,
    });
  }

  /// Full-session transcript for one language, for a phone reading instead of
  /// listening (falls back to `lines` for test fakes that only populate the
  /// rolling window). Empty when no feed is on air in that language — the phone
  /// says so rather than showing a blank pane it cannot explain.
  listenerCaptions(language: string): CaptionLine[] {
    const channel = [...this.channels, ...this.onDemandChannels].find(
      (c) => c.targetLanguage === language,
    );
    return channel?.captions.history ?? channel?.captions.lines ?? [];
  }

  /// Session id for a feed's caption buffer, so phones detect when an
  /// on-demand or restarted feed starts fresh from line id 0.
  listenerCaptionSessionId(language: string): string | undefined {
    const channel = [...this.channels, ...this.onDemandChannels].find(
      (c) => c.targetLanguage === language,
    );
    return channel?.captions.sessionId;
  }

  // MARK: - On-demand feeds

  /// The extra feeds phones have caused, in the order they started.
  get onDemandChannels(): ChannelHandle[] {
    return [...this.onDemand.values()].map((entry) => entry.channel);
  }

  /// The most languages phones may have started at once: none when "Let
  /// phones choose any language" is off (the default), otherwise what this
  /// computer should run (sessionBudget) less the languages the desk is
  /// running, and never above a number the church set on an older build. A safety ceiling, not the church's number: a phone
  /// must not be able to push the laptop carrying the service past what it
  /// can do (Kyler's decision, 2026-12-11).
  get onDemandLimit(): number {
    if (!this.settings.phonesChooseLanguages) return 0;
    const desk = this.channels.length > 0 ? this.channels.length : this.settings.feeds.length;
    const machine = Math.max(0, this.sessionBudget - desk);
    // Never above a number the church set itself on an older build.
    const cap = this.settings.phonesChooseCap;
    return cap === null ? machine : Math.min(cap, machine);
  }

  /// How many more on-demand feeds this console would start right now. Zero
  /// while idle: a feed cannot exist without a session to hang off, and
  /// publishing a menu of languages before Go Live would promise a service
  /// nobody has started.
  get onDemandHeadroom(): number {
    if (this.channels.length === 0) return 0;
    const free = this.onDemandLimit - this.onDemand.size;
    if (free > 0) return free;
    // Full, but one of the feeds is empty and only running out a slice it
    // paid for: it would give way, so there is room for one more.
    return free === 0 && this.evictableFeed() !== null ? 1 : 0;
  }

  /// The empty on-demand feed that would be stopped to make room for a new
  /// language, or null when none may be (see pickEviction).
  private evictableFeed(): string | null {
    // Never a language a phone is on, or joining, right now: the idle marks
    // are only as fresh as the last sweep, and a listener returning to a held
    // feed must not have it taken from under them.
    const demanded = this.demandedLanguages();
    return pickEviction(
      [...this.onDemand.entries()]
        .filter(([language]) => !demanded.has(language))
        .map(([language, entry]) => ({ language, idleSinceMs: entry.idleSinceMs })),
      this.now(),
      this.evictionsMs,
    );
  }

  /// A phone asked for a language nothing is speaking. Start one, or refuse.
  ///
  /// Returns the stream the listener will hear, or null when this console will
  /// not (or could not) serve it — the broadcast turns a null into a dropped
  /// peer, so the phone learns quickly rather than waiting on an answer that is
  /// never coming.
  ///
  /// The ceiling is checked and the map written SYNCHRONOUSLY, before anything
  /// is awaited, for the same reason the broadcast reserves a listener slot up
  /// front: a limit tested against a map that is only written after an await is
  /// not a limit at all — a burst of joins all pass the check before any of them
  /// lands, which is exactly the case that costs money. Registering up front
  /// also means a second phone asking for the same language while the first is
  /// still connecting waits for that feed instead of opening a second session
  /// in the same language.
  async startOnDemandFeed(language: string): Promise<ListenerFeed | null> {
    let existing = this.onDemand.get(language);
    // A feed that stopped itself (it dropped with nobody on it) is still
    // registered until the next sweep, with its playback graph closed. Joining
    // it would hand the phone nothing; it is cleared and started afresh.
    if (existing && existing.channel.state.kind === "idle") {
      this.dropOnDemandFeed(language, "it had stopped");
      existing = undefined;
    }
    if (existing) {
      // Somebody is on their way onto it: from this moment a drop reconnects.
      // The sweep would say so too, but only on its next tick.
      existing.channel.setUnattended?.(false);
      const stream = await this.awaitFeedStream(existing.channel);
      return stream ? { language, stream } : null;
    }
    if (this.channels.length === 0) return null; // not live: nothing to hang a feed off
    // Never shadow a configured slot. Reaching here with a slot's own language
    // means that slot produced no stream — it failed, or is mid-reconnect — and
    // opening a second session in the same language would pay twice for one
    // sermon AND hide a broken headset feed behind a working phone one. That
    // failure belongs on the operator's rail, where they can fix it.
    if (this.channels.some((c) => c.targetLanguage === language)) return null;
    if (!isGeminiTarget(language)) {
      // A language this build can neither speak nor explain itself in. Only
      // reachable by a hand-made request — the published menu never offers one.
      this.errorLog.record(this.now(), "error", `listeners: cannot speak ${language}`);
      return null;
    }
    if (this.onDemandHeadroom <= 0) {
      this.errorLog.record(
        this.now(),
        "error",
        `listeners: ${geminiTargetName(language)} refused — on-demand limit ` +
          `(${this.onDemandLimit}) reached`,
      );
      this.emit();
      return null;
    }

    // At the ceiling with an empty held feed: it gives way. Headroom was
    // positive only because it would.
    if (this.onDemandLimit - this.onDemand.size <= 0) {
      const evict = this.evictableFeed();
      if (evict !== null) {
        this.dropOnDemandFeed(evict, `nobody listening, making room for ${geminiTargetName(language)}`);
        this.evictionsMs.push(this.now());
      }
    }

    const channel = this.createOnDemandChannel(language, () => this.onChannelChange());
    // Registered before start(), and with the idle clock already running: if
    // the phone that caused this never arrives, the sweep reaps it on the
    // ordinary schedule instead of leaving a session nobody is paying attention
    // to. A listener that does arrive clears the mark on the next tick.
    this.onDemand.set(language, { channel, idleSinceMs: this.now() });
    this.errorLog.record(
      this.now(),
      "state",
      `listeners: starting ${geminiTargetName(language)} on request ` +
        `(${this.onDemand.size}/${this.onDemandLimit})`,
    );
    channel.setVolume(this.volume);
    const held = this.isHolding;
    channel.start();
    // start() enters connecting synchronously. An idle channel ignores
    // setHold, so set the intent here, before the first handshake can finish.
    if (held) {
      if (channel.setHold) channel.setHold(true);
      else channel.toggleHold();
    }
    this.emit();

    const stream = await this.awaitFeedStream(channel);
    if (!stream) {
      // Not stopped here. The feed may still be coming good — a slow uplink is
      // not a failed session — and the phone that gave up can simply tap again
      // and land on it. If nobody does, the sweep drops it.
      this.errorLog.record(
        this.now(),
        "error",
        `listeners: ${geminiTargetName(language)} not ready in time`,
      );
      this.emit();
      return null;
    }
    return { language, stream };
  }

  /// Wait for a feed's audio graph, but not longer than a phone will wait for
  /// an answer. See ON_DEMAND_START_TIMEOUT_MS for why giving up first is the
  /// better failure.
  private awaitFeedStream(channel: ChannelHandle): Promise<MediaStream | null> {
    return withinMs(
      channel.listenerStream?.() ?? Promise.resolve(null),
      ON_DEMAND_START_TIMEOUT_MS,
      null,
    );
  }

  /// Stop any on-demand feed whose listeners have all gone and stayed gone.
  ///
  /// Runs on the broadcast's poll tick, because the room being open is exactly
  /// the condition under which these feeds are worth anything. The decision
  /// itself is in lib/onDemand.ts, tested without a socket or a phone; this is
  /// the wiring, and it is public for the same reason listenerFeeds is — the
  /// broadcast drives it, and it is the one thing standing between a visitor's
  /// language and an open session nobody is listening to.
  sweepOnDemandFeeds(): void {
    if (this.onDemand.size === 0) return;
    // Every peer's language, INCLUDING peers still negotiating — a feed must
    // not be reaped in the seconds between being started and its listener
    // arriving on it.
    const demanded = this.demandedLanguages();
    // A feed that stopped itself is gone whoever is still connected to it:
    // its track has ended, and left registered it would be offered as running
    // and refuse every phone that asked for it.
    for (const [language, entry] of [...this.onDemand.entries()]) {
      if (entry.channel.state.kind === "idle") this.dropOnDemandFeed(language, "it had stopped");
    }
    if (this.onDemand.size === 0) {
      this.emit();
      return;
    }
    const feeds: OnDemandFeedState[] = [...this.onDemand.entries()].map(([language, entry]) => {
      // On included time the slice is already spent: let an empty feed run it
      // out, so a phone that asks again lands on it instead of buying another.
      // Only the slice it emptied on (see heldUntilMs), and only while it is
      // actually translating — an empty feed that has dropped is stopped on
      // the ordinary grace period rather than left to reconnect for nobody.
      const translating =
        entry.channel.state.kind === "live" || entry.channel.state.kind === "holding";
      const paidUntilMs = entry.channel.paidUntilMs ?? null;
      // Somebody is on it, or it is not on included time (any more): no hold.
      if (demanded.has(language) || paidUntilMs === null) entry.heldUntilMs = null;
      // Captured once, from a feed that is actually translating: one caught
      // mid-reconnect would be holding the slice that has just run out.
      else if (translating) entry.heldUntilMs ??= paidUntilMs;
      return {
        language,
        idleSinceMs: entry.idleSinceMs,
        paidUntilMs: translating ? entry.heldUntilMs : null,
      };
    });
    const { idleSinceMs, stop } = sweepOnDemand(feeds, demanded, this.now());
    for (const [language, mark] of idleSinceMs) {
      const entry = this.onDemand.get(language);
      if (!entry) continue;
      entry.idleSinceMs = mark;
      // Empty past the grace period: it is up only to run out a paid slice,
      // so if it drops it must not reconnect — that would buy another, for
      // nobody. Within the grace period it reconnects as any feed does, for
      // the listener who is on their way back.
      entry.channel.setUnattended?.(mark !== null && this.now() - mark >= ON_DEMAND_GRACE_MS);
    }
    for (const language of stop) {
      this.dropOnDemandFeed(language, "nobody listening");
    }
    if (stop.length > 0) this.emit();
  }

  /// Every language a phone is on or joining right now.
  private demandedLanguages(): Set<string> {
    return new Set((this.broadcast?.listeners ?? []).map((l) => l.language));
  }

  private dropOnDemandFeed(language: string, why: string): void {
    const entry = this.onDemand.get(language);
    if (!entry) return;
    this.onDemand.delete(language);
    entry.channel.stop();

    this.errorLog.record(
      this.now(),
      "state",
      `listeners: stopped ${geminiTargetName(language)} — ${why}`,
    );
  }

  /// Every on-demand feed down at once. Called when the room closes for any
  /// reason: a session that nobody can reach any more must not keep billing.
  private stopOnDemandFeeds(why: string): void {
    if (this.onDemand.size === 0) return;
    for (const language of [...this.onDemand.keys()]) this.dropOnDemandFeed(language, why);
  }

  startListeners(): void {
    if (this.broadcast) return;
    if (this.channels.length === 0) {
      this.errorLog.record(this.now(), "error", "listeners: not live — go live first");
      this.emit();
      return;
    }
    this.roomClosedThisSession = false;
    this.phoneRoomRefused = null;
    this.broadcast = new ListenerBroadcast({
      signal: this.signal,
      feeds: () => this.listenerFeeds(),
      startFeed: (language) => this.startOnDemandFeed(language),
      languages: () => this.listenerLanguages(),
      captions: (language) => this.listenerCaptions(language),
      captionSessionId: (language) => this.listenerCaptionSessionId(language),
      onTick: () => this.sweepOnDemandFeeds(),
      // Written down as well as shown: the rail's line falls off after two
      // minutes, and the log is what explains the service afterwards.
      onCantHear: (language) => {
        // The broadcast limits each CONNECTION; a phone that rejoins is a new
        // one. This limits the log line itself, per language, so no number of
        // reconnecting phones can bury the record of the service.
        const at = this.now();
        if (at - (this.lastCantHearLogMs.get(language) ?? -Infinity) < 30_000) {
          this.emit();
          return;
        }
        this.lastCantHearLogMs.set(language, at);
        this.errorLog.record(
          this.now(),
          "device",
          `listeners: a phone on ${geminiTargetName(language)} says it cannot hear`,
        );
        this.emit();
      },
      relayAuth: () => this.account.accessToken,
      // The answer is said in the event log, once per session: it is the only
      // place an operator can learn that the code on their sign is not
      // reserved for them.
      bindCode: async (room, host) => {
        const answer = await this.bindRoomCode(room, true, host);
        const said =
          answer === "disputed"
            ? `room code ${room} is not reserved for this organization: more than one organization has used it. ` +
              `It works as before, but write to ${CONTACT_EMAIL} to settle it`
            : answer === "in_use"
              ? `room code ${room} was used by a different console in the last day, so it is not reserved for this organization yet. ` +
                `If that console was not yours, write to ${CONTACT_EMAIL}`
              : answer === "unknown"
                ? `could not confirm that room code ${room} is reserved for this organization — it will be asked again next session`
                : null;
        if (said) {
          this.errorLog.record(this.now(), "state", `listeners: ${said}`);
          this.emit();
        }
      },
      onChange: () => {
        // The broadcast can stop ITSELF — a signalling store that has gone away
        // takes the room down from inside the poll loop. No tick ever arrives
        // after that, so the sweep would never run and every feed a phone had
        // asked for would keep billing with nobody able to reach it.
        if (this.broadcast && this.broadcast.room === null) {
          this.stopOnDemandFeeds("the listener room closed");
          // And let go of it. A broadcast that stopped itself was still held
          // here, so startListeners() returned early ever after: the room
          // could not be reopened — from the desk or the remote, which was
          // told it had worked — without ending the service.
          this.broadcast = null;
        }
        this.emit();
      },
      onError: (message) => {
        this.errorLog.record(this.now(), "error", `listeners: ${message}`);
        this.emit();
      },
      // No plan, or signed out. Phones are on for every session now, so this
      // is an expected state for a church that does not pay for phones, not a
      // fault: said once on this page, as a state line.
      onRefused: (message) => {
        this.phoneRoomRefused = message.replace(/^phones: /, "");
        if (!this.roomRefusalsLogged.has(message)) {
          this.roomRefusalsLogged.add(message);
          this.errorLog.record(this.now(), "state", `listeners: ${message}`);
        }
        this.emit();
      },
    });
    const room = this.broadcast.start(this.settings.fixedRoomCode);
    this.errorLog.record(this.now(), "state", `listeners: room ${room} open`);
    this.emit();
  }

  /// Records `code` as this organization's permanent room code, so no other
  /// organization's console can open the room a printed sign points at.
  /// Asked by Settings when a code is typed, and by every session that opens
  /// the room (`inUse`).
  ///
  /// "taken": another organization holds the code. "in_use": another console
  /// is using it right now, or was within the last half day. "disputed": more
  /// than one organization had saved it, so it is nobody's yet. "unknown": not
  /// signed in, offline, or the server could not say — the code is used as it
  /// always was, and asked about again when a session next opens it.
  ///
  /// `host` is the secret this console presents for the code's room: the one
  /// a running session claimed it with, or (from Settings) the one this
  /// browser keeps for the code.
  async bindRoomCode(
    code: string,
    inUse: boolean,
    host = roomHostSecret(code, undefined, false),
  ): Promise<"bound" | "taken" | "in_use" | "disputed" | "unknown"> {
    const state = this.account.state;
    if (state.kind !== "signed-in") return "unknown";
    try {
      return await this.signal.bindRoom(code, host, state.church.id, inUse);
    } catch (e) {
      if (e instanceof SignalError && e.code === "room_bound") return "taken";
      if (e instanceof SignalError && e.code === "room_taken") return "in_use";
      return "unknown";
    }
  }

  stopListeners(): void {
    const broadcast = this.broadcast;
    if (!broadcast) return;
    // Cleared first: stop() reports the closed room through onChange, which
    // clears it too.
    this.broadcast = null;
    broadcast.stop();
    // The only reason these feeds exist is the phones that asked for them, and
    // the room they asked through has just closed.
    this.stopOnDemandFeeds("the listener room closed");
    this.errorLog.record(this.now(), "state", "listeners: room closed");
    this.emit();
  }

  /// The one place a feed is constructed.
  ///
  /// There were two until 2026-08-20 — this one, and a near-duplicate inside the
  /// constructor for a single-feed engine that took a different route to
  /// playback. Gemini takes one target language per socket, so N languages is N
  /// sessions, and slot 0 is always enabled: every session is a slot, and there
  /// is no second shape to keep in step.
  private buildChannel(slot: Feed, onChange: () => void): ChannelHandle {
    const channel = new GeminiChannel({
      targetLanguage: slot.targetLanguage,
      apiKey: () => this.settings.geminiKeys.active(),
      ...this.includedDeps(),
      inputDeviceId: resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []).deviceId,
      inputChannel: this.settings.inputChannel,
      inputChannelCount: this.inputChannelCount,
      outputDeviceId: resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? []).deviceId,
      onLocalStream: (stream) => {
        this.meterDbfs = null;
        this.inputStream = stream;
        this.emit();
      },
      getNoiseFloorDb: () => this.settings.inputFloorDb,
      onGate: (gate) => this.registerGate(gate),
      ...(this.router ? { router: this.router, output: parseOutputSpec(slot.output) } : {}),
      label: geminiTargetName(slot.targetLanguage),
      glossary: this.settings.geminiGlossary,
      roomLanguages: this.activeRoomLanguages,
      captionLines: this.settings.captionLineCount,
      model: () => this.settings.geminiLiveModel ?? defaultGeminiLiveModel(),
      onTranscript: (part) => this.noteTranscript(slot.targetLanguage, part),
      onDiag: (message) => {
        this.errorLog.record(this.now(), "state", message);
        this.emit();
      },
    });
    channel.onChange = onChange;
    return channel;
  }

  /// A feed for a language a phone asked for. The same engine as a configured
  /// slot, wired differently in three ways, each of them a deliberate refusal
  /// to touch the service the operator is running:
  ///
  /// - NO ROUTER. A routed feed lands on a channel of the Dante interface, and
  ///   every channel there belongs to a headset the operator assigned. There is
  ///   no free channel to give a visitor's language, and taking one would put
  ///   Korean in somebody else's ear mid-sermon.
  /// - NO OUTPUT DEVICE, and `listenersOnly` — so it is not audible in the
  ///   building at all. Without that flag the engine's own playback graph
  ///   reaches the destination, and a language nobody in the room asked for
  ///   would play out loud over whatever the booth laptop drives.
  /// - NO `onLocalStream`. The VU meter follows the capture the operator is
  ///   watching; a feed a congregant caused must not re-point the console's
  ///   own instrument.
  ///
  /// What it DOES share is the input: the same device, the same channel, the
  /// same gate floor (registered so the Live screen's fader moves it too). It
  /// is the same sermon, translated again. That does mean another
  /// getUserMedia of the same interface and another AudioWorklet per feed —
  /// which is what the operator's ceiling exists to bound, and why its
  /// default is small.
  private buildOnDemandChannel(language: string, onChange: () => void): ChannelHandle {
    const channel = new GeminiChannel({
      targetLanguage: language,
      apiKey: () => this.settings.geminiKeys.active(),
      ...this.includedDeps(),
      inputDeviceId: resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []).deviceId,
      inputChannel: this.settings.inputChannel,
      inputChannelCount: this.inputChannelCount,
      outputDeviceId: null,
      listenersOnly: true,
      getNoiseFloorDb: () => this.settings.inputFloorDb,
      onGate: (gate) => this.registerGate(gate),
      label: geminiTargetName(language),
      glossary: this.settings.geminiGlossary,
      roomLanguages: this.activeRoomLanguages,
      captionLines: this.settings.captionLineCount,
      model: () => this.settings.geminiLiveModel ?? defaultGeminiLiveModel(),
      onTranscript: (part) => this.noteTranscript(language, part),
      onDiag: (message) => {
        this.errorLog.record(this.now(), "state", `on request: ${message}`);
        this.emit();
      },
    });
    channel.onChange = onChange;
    return channel;
  }

  // MARK: - Transcripts

  private noteTranscript(
    language: string,
    part: { role: TranscriptRole; text: string; model: string } | null,
  ): void {
    if (this.transcripts.recordingId === null) return;
    // Asked of storage each time, because the switch may have been turned off
    // in another window, and off means now.
    if (!this.settings.savesTranscripts(this.logSessionChurchId)) {
      void this.transcripts.end();
      this.emit();
    } else if (part === null) this.transcripts.breakLines(language);
    else this.transcripts.note(language, part.role, part.text, part.model);
  }

  /// Whose switch Settings shows: the running session's organization, or else
  /// the one signed in.
  private get transcriptChurchId(): string | null {
    return this.logSessionId !== null ? this.logSessionChurchId : this.signedInChurchId;
  }

  get savesTranscripts(): boolean {
    return this.settings.savesTranscripts(this.transcriptChurchId);
  }

  /// Turning it on applies from the next Go Live. Turning it off stops the
  /// running session's at once: somebody who asks for people's words to stop
  /// being written down is not asking about next week.
  setSaveTranscripts(on: boolean): void {
    this.settings.setSavesTranscripts(this.transcriptChurchId, on);
    if (!on) void this.transcripts.end();
    this.emit();
  }

  /// This organization's saved transcripts, newest first.
  async savedTranscripts(): Promise<TranscriptSession[]> {
    await this.transcripts.settled(); // a session that just ended is still being written
    return savedTranscripts(this.transcriptDb, this.signedInChurchId, this.now(), this.transcripts.recordingId);
  }

  /// The organization's consent to share transcripts: an id when on, null when
  /// off, undefined while it is not known. Only an id ever shares anything.
  sharingConsent: string | null | undefined = undefined;
  /// Sharing could not be turned on; for the switch to say.
  sharingFailed = false;
  sharingBusy = false;
  /// Passes that sent something, so a drawn list knows to be read again.
  sharePasses = 0;
  private sharingChurchId: string | null = null;
  /// Which question to the server is the latest. An answer to an older one is
  /// ignored: a slow read must not undo a switch pressed since.
  private sharingAsk = 0;
  /// Sends and deletes, one at a time, so that neither can overtake the other.
  private shareQueue: Promise<void> = Promise.resolve();

  /// "Off" was pressed and the server has not confirmed it yet.
  get sharingOffPending(): boolean {
    const churchId = this.signedInChurchId;
    return churchId !== null && this.settings.sharingOffPending(churchId);
  }

  /// Read again for each organization that signs in, and forgotten the moment
  /// it is not the one signed in: one organization's yes is nobody else's.
  private followAccountForSharing(): void {
    const churchId = this.signedInChurchId;
    if (churchId === this.sharingChurchId) return;
    this.sharingChurchId = churchId;
    this.sharingAsk += 1;
    this.sharingConsent = undefined;
    this.sharingFailed = false;
    this.sharingBusy = false;
    if (churchId !== null) void this.refreshSharing().then(() => this.shareSaved());
  }

  /// Ask the server where sharing stands, or, if "off" is still owed, ask for
  /// that again.
  async refreshSharing(): Promise<void> {
    if (this.signedInChurchId === null || this.sharingBusy) return;
    if (this.sharingOffPending) return this.setTranscriptSharing(false);
    const ask = ++this.sharingAsk;
    const consent = await this.account.transcriptSharing();
    if (ask !== this.sharingAsk || consent === undefined) return; // keep what was last known
    this.sharingConsent = consent;
    this.emit();
  }

  async setTranscriptSharing(on: boolean): Promise<void> {
    const churchId = this.signedInChurchId;
    if (churchId === null || this.sharingBusy) return;
    const ask = ++this.sharingAsk;
    this.sharingBusy = true;
    this.sharingFailed = false;
    // Off counts from the press, whether or not the server can be told yet.
    if (!on) {
      this.transcripts.withdraw();
      this.sharingConsent = null;
      this.settings.setSharingOffPending(churchId, true);
    }
    this.emit();
    const change = async (to: boolean) => {
      const consent = await this.account.setTranscriptSharing(to);
      // No answer is not a no: the change may have been made and the reply
      // lost, so where it now stands is asked for, not assumed.
      return consent === undefined && ask === this.sharingAsk ? this.account.transcriptSharing() : consent;
    };
    let consent: string | null | undefined;
    // An "off" still owed comes first, before an "on" too: the server would
    // take that "on" as nothing new, and keep what it was told to delete.
    // Only its own yes to the "off" settles it, for the organization that
    // pressed it, whoever is here by then.
    if (this.settings.sharingOffPending(churchId)) {
      consent = await change(false);
      if (consent === null) this.settings.setSharingOffPending(churchId, false);
      if (ask !== this.sharingAsk) return;
    }
    if (on && !this.settings.sharingOffPending(churchId)) {
      consent = await change(true);
      if (ask !== this.sharingAsk) return;
    }
    const owed = this.settings.sharingOffPending(churchId);
    this.sharingBusy = false;
    if (on && !owed) {
      if (consent !== undefined) this.sharingConsent = consent;
      this.sharingFailed = typeof consent !== "string";
    }
    this.emit();
  }

  /// Send what may be sent, and never during a session.
  shareSaved(): Promise<void> {
    return this.inShareQueue(async () => {
      const churchId = this.signedInChurchId;
      const consentId = this.sharingConsent;
      const stop = () =>
        this.channels.length > 0 ||
        this.signedInChurchId !== churchId ||
        this.sharingConsent !== consentId ||
        this.sharingOffPending; // pressed in another window
      if (churchId === null || typeof consentId !== "string" || stop()) return;
      const { sent, off } = await shareTranscripts(
        this.transcriptDb,
        { churchId, consentId, nowMs: this.now(), recordingId: this.transcripts.recordingId, busy: stop },
        (session, lines) => this.account.shareTranscript(churchId, consentId, session.id, lines),
      );
      if (sent > 0) {
        this.sharePasses += 1;
        this.emit();
      }
      // Changed from another laptop. What was recorded under the old consent
      // stays unsent; the next session goes by the answer.
      if (off) await this.refreshSharing();
    }).catch(() => {}); // tried again at the next sign-in or End Session
  }

  private inShareQueue(work: () => Promise<void>): Promise<void> {
    const done = this.shareQueue.then(work);
    this.shareQueue = done.catch(() => {});
    return done;
  }

  async transcriptFile(session: TranscriptSession): Promise<string> {
    if (session.id === this.transcripts.recordingId) await this.transcripts.flush();
    return transcriptText(session, await this.transcriptDb.lines(session.id));
  }

  /// Whether to call this one shared. Not once its consent is known to be
  /// over: withdrawing deleted it there. For the label only, because what this
  /// window knows can be out of date.
  mayBeShared(session: TranscriptSession): boolean {
    if (typeof session.consentId !== "string") return false;
    return (
      this.sharingConsent === undefined || this.sharingOffPending || this.sharingConsent === session.consentId
    );
  }

  /// Deletes the shared copy first, so a failure leaves the row to try again
  /// from rather than a copy nobody can see. Asked for any session recorded
  /// under a consent, sent or not, in force or not: the server then refuses it for good, so a
  /// send still on its way, from here or another window, stores nothing.
  deleteTranscript(session: TranscriptSession): Promise<void> {
    return this.inShareQueue(async () => {
      if (session.id === this.transcripts.recordingId) return; // End Session first
      if (session.churchId !== null && typeof session.consentId === "string") {
        if (!(await this.account.deleteSharedSession(session.churchId, session.id))) {
          throw new Error("the shared copy could not be deleted");
        }
      }
      await this.transcriptDb.remove(session.id);
    });
  }

  stopLive(): void {
    // The element carries nothing during a service any more — Gemini plays
    // through its own graph — but the test tone still uses it, and silencing
    // it here costs nothing.
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.srcObject = null;
    }
    // Before the router and tap close: the listener feeds hang off their graphs.
    this.broadcast?.stop();
    this.broadcast = null;
    this.phoneRoomRefused = null;
    // End Session ends every session, including the ones the operator did not
    // start. Nothing here may survive the transport going idle — a socket left
    // open after the service is a bill with no service attached to it.
    this.stopOnDemandFeeds("session ended");
    this.evictionsMs = [];
    for (const channel of this.channels) channel.stop();
    this.channels = [];
    this.liveFeeds = [];
    this.liveCaptionLines = null;
    this.liveRoomLanguages = null;
    this.gates.clear(); // each channel closed its own gate in stop()
    this.router?.close();
    this.router = null;
    this.liveSinceMs = null;
    this.resetActivity();
    this.inputStream = null;
    this.meterDbfs = null;
    // A pull during the service was not adopted then (it would have moved
    // the room's level); now nothing is live, take it, so the faders and the
    // test beep show what the next Go Live will play.
    this.volume = this.settings.defaultVolume;
    void this.transcripts
      .end()
      .then(() => this.refreshSharing())
      .then(() => this.shareSaved());
    if (this.logSessionId !== null) {
      this.errorLog.record(this.now(), "state", "session ended");
      this.logSessionId = null;
      this.logSessionChurchId = null;
      // Now, not on the timer: End Session is the last thing an operator does
      // before closing the laptop.
      void this.eventOutbox.flush();
    }
    this.emit();
    void this.startPreview();
  }

  /// The count the running session's caption buffers were built with; null
  /// between sessions.
  private liveCaptionLines: number | null = null;
  /// The spoken-language hints the running session started with; null between
  /// sessions so Live and Settings reflect what is actually on air.
  private liveRoomLanguages: string[] | null = null;

  /// Spoken-language hints in force right now: snapshotted at Go Live while a
  /// session runs, or the saved setting between sessions.
  get activeRoomLanguages(): string[] {
    return this.liveRoomLanguages ?? this.settings.roomLanguages;
  }

  /// How many rows tall the captions well is: Settings' "Caption lines on
  /// screen", as it stood at Go Live while a session runs. The caption buffer
  /// takes its count then, and a well that followed a mid-service change
  /// would disagree with it — and move the screen under the operator.
  get captionRows(): number {
    return this.liveCaptionLines ?? this.settings.captionLineCount;
  }

  /// Whether the session is being held. True when any running feed is — the
  /// same reading the Live screen's Hold/Resume button has always used.
  get isHolding(): boolean {
    // The intent where a channel reports one: a single feed mid-reconnect is
    // not "holding", and a button that read the state then said Hold on a
    // held session and did nothing when pressed.
    return [...this.channels, ...this.onDemandChannels].some(
      (c) => c.holdWanted ?? c.state.kind === "holding",
    );
  }

  /// The button at the desk: flip whatever the session is currently doing.
  toggleHold(): void {
    this.setHold(!this.isHolding);
  }

  /// Hold, or resume — stated as the state wanted rather than as a flip.
  ///
  /// Hold applies to every running feed — the operator is muting the room, and
  /// a phone is in the room. On-demand feeds included: the operator who holds
  /// because something is being said that should not be translated means all of
  /// it, not just the languages they configured.
  ///
  /// AN INTENT, NOT A TOGGLE, and that is what makes it safe to drive from a
  /// paired remote: a toggle delivered twice — a laggy iPad, a double tap, a
  /// message retried over a data channel — leaves the session in the state
  /// nobody asked for, mid-sermon, with no error anywhere. Asking to be held
  /// twice is being held. It also settles a disagreement the toggle could
  /// create between two feeds, where one holding and one live meant a press
  /// inverted both into the opposite disagreement.
  ///
  /// A feed that is connecting or reconnecting takes the intent too, and
  /// comes up in the state asked for (GeminiChannel.setHold). Feeds added
  /// later inherit the same intent in startOnDemandFeed.
  setHold(held: boolean): void {
    for (const channel of [...this.channels, ...this.onDemandChannels]) {
      // The channel takes the intent itself where it can: a feed that is
      // mid-reconnect is not "holding" yet, and deciding from its state here
      // left it in whichever state the last flip happened to produce.
      if (channel.setHold) channel.setHold(held);
      else if ((channel.state.kind === "holding") !== held) channel.toggleHold();
    }
    // A feed that is reconnecting or failed takes the intent without changing
    // state, so nothing else would redraw the button.
    this.emit();
  }

  /// Whether the feed at this position in `feedFacts()` can be restarted right
  /// now: a session is open, the engine can do it, and the feed is not already
  /// on its way up (a restart then would only make it later).
  canRestartFeed(index: number): boolean {
    const channel = [...this.channels, ...this.onDemandChannels][index];
    if (!channel?.restart || this.channels.length === 0) return false;
    // The channel knows more than its state says: how long it has been
    // connecting, and whether anyone is listening to it.
    if (channel.canRestart !== undefined) return channel.canRestart;
    const kind = channel.state.kind;
    return kind !== "idle" && kind !== "connecting" && kind !== "reconnecting";
  }

  /// Whether a restart now would be paid for from included time: there is no
  /// key of the organization's own, which every start tries first. The Live
  /// screen asks twice when this is so.
  get restartSpendsIncludedTime(): boolean {
    return this.settings.geminiKeys.active() === null;
  }

  /// Restart ONE feed, by its position in `feedFacts()` — the others keep
  /// translating. The channel does the work; this only finds it and logs who
  /// asked, so the event log reads as a person's action and not a fault.
  ///
  /// `language` is the one the pressed tile was drawn with. On-request feeds
  /// come and go from the middle of the list, so between a feed ending and the
  /// next redraw a position can belong to a different language; a press then
  /// does nothing rather than restart the wrong one.
  restartFeed(index: number, language?: string): void {
    if (!this.canRestartFeed(index)) return;
    const channel = [...this.channels, ...this.onDemandChannels][index]!;
    if (language !== undefined && channel.targetLanguage !== language) return;
    // Read before the restart, and said in the log because nothing else on
    // the screen tells the operator a press costs anything. "May", because
    // the purchase is decided inside the start that follows and does not
    // always happen: a token never used is reused, a feed that has bought
    // too much lately waits, and a key added in Settings since takes over.
    const included = this.restartSpendsIncludedTime;
    if (channel.restart!() !== false) {
      this.errorLog.record(
        this.now(),
        "state",
        `${geminiTargetName(channel.targetLanguage)}: restarted by the operator` +
          (included ? " — this may use a new slice of included time" : ""),
      );
    }
    this.emit();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    this.settings.defaultVolume = this.volume;
    for (const channel of [...this.channels, ...this.onDemandChannels]) {
      channel.setVolume(this.volume);
    }
    // Phones follow the operator's volume: the listener taps sit after the
    // feed gain on the router graph, and an on-demand feed's own gain is the
    // only thing between its engine and the phone.
    //
    // Emitted so the church's copy is synced (emit schedules it) and every
    // other fader — Live, Settings, the remote — follows this one.
    this.emit();
  }

  // MARK: - What the operator reads

  /// Every feed the operator should see, as plain facts.
  ///
  /// ONE SOURCE FOR TWO SURFACES. The booth's tiles and a paired remote's tiles
  /// are built from this same list, turned into views by lib/consoleView. Two
  /// surfaces deriving "is this feed live?" separately would eventually
  /// disagree, and an operator with two instruments giving different answers
  /// about the same feed has to work out which one is lying — mid-sermon, about
  /// the one thing this product exists to make impossible to miss.
  ///
  /// While IDLE it describes the CONFIGURED feeds, so routing can be confirmed
  /// before going live rather than discovered during the service.
  feedFacts(): (FeedFacts & { language: string; holding: boolean; onDemand?: true })[] {
    if (this.channels.length === 0) {
      // The listed feeds, which may be none.
      return this.settings.feeds.map((slot) => ({
        name: geminiTargetName(slot.targetLanguage),
        language: slot.targetLanguage,
        route: formatOutputSpec(slot.output),
        kind: "standby",
        holding: false,
      }));
    }
    const facts = (
      channel: ChannelHandle,
      route: string,
      onDemand: boolean,
    ): FeedFacts & { language: string; holding: boolean; onDemand?: true } => ({
      name: geminiTargetName(channel.targetLanguage),
      language: channel.targetLanguage,
      route,
      kind: channel.state.kind,
      holding: channel.state.kind === "holding",
      ...(channel.utterancesSpoken === undefined ? {} : { spoken: channel.utterancesSpoken }),
      ...(channel.lastUtteranceAtMs === undefined
        ? {}
        : { lastSpokenAtMs: this.heardUntilMs(channel) }),
      // Only the room's own feeds are held to the input. A phone-only feed
      // is nobody in the building, and it is dropped the moment its listener
      // leaves — it must never colour the band.
      ...(onDemand
        ? {}
        : {
            ...this.evidence(channel),
            ...(this.feedLiveSinceMs.has(channel)
              ? { liveForS: (this.now() - this.feedLiveSinceMs.get(channel)!) / 1000 }
              : {}),
          }),
      ...(onDemand ? { onDemand: true as const } : {}),
    });
    return [
      // The operator's feeds first and unchanged, indexed against the feeds
      // this session started for their output channel — the reason on-demand
      // feeds are a separate list in the store rather than appended to
      // `channels`. Not against Settings' list: a language this build cannot
      // speak is left out at Go Live, and every tile after it was named with
      // its neighbour's output.
      ...this.channels.map((channel, i) =>
        facts(channel, formatOutputSpec(this.liveFeeds[i]?.output ?? "device"), false),
      ),
      // Then the ones a phone caused. Where a slot names a Dante channel, these
      // say where they actually go: nowhere in the building.
      ...this.onDemandChannels.map((channel) => facts(channel, "on request · phones", true)),
    ];
  }

  /// The configured feeds that are actually RUNNING — the ones carrying the
  /// service into the room. What the OUTPUT reading is measured over, and it
  /// differs from `feedFacts` in two deliberate ways:
  ///
  /// - No on-demand feeds. A congregant's phone-only feed going quiet is not
  ///   the house feed going quiet, and must not turn the operator's readout red.
  /// - EMPTY while idle, where `feedFacts` describes the configured slots. The
  ///   tiles exist before Go Live so routing can be confirmed; the OUTPUT
  ///   reading is about audio moving, and a slot that has not started has not
  ///   gone silent — it is in standby, which is what an empty list says
  ///   (lib/consoleView.outputTelemetry).
  configuredFeedFacts(): FeedFacts[] {
    if (this.channels.length === 0) return [];
    return this.feedFacts().filter((feed) => feed.onDemand === undefined);
  }

  /// Phones that pressed "Can't hear?" in the last two minutes, as the line
  /// the Listeners card prints — or null when none have. Reported, never
  /// acted on: one phone with a dead earbud must not look like a dead feed.
  get listenersCantHear(): string | null {
    const counts = this.broadcast?.cantHear(this.now());
    if (!counts || counts.size === 0) return null;
    const total = [...counts.values()].reduce((n, c) => n + c, 0);
    const where = [...counts.keys()].map((code) => geminiTargetName(code)).join(", ");
    return `${total} ${total === 1 ? "listener says" : "listeners say"} they can't hear · ${where}`;
  }

  // MARK: - The shared clock

  private resetActivity(): void {
    this.speakerTrace = emptyTrace();
    this.feedTraces.clear();
    this.captionMarks.clear();
    this.feedLiveSinceMs.clear();
    this.unanswered.clear();
    this.lastCantHearLogMs.clear();
    this.inputWindowPeakDbfs = null;
    this.speakerLastHeardMs = null;
    this.speakerMeasuredMs = null;
    this.lastSampleMs = null;
    if (this.channels.length === 0) this.inputProbe.detach();
  }

  /// One tick of the rail's clock: did the input carry sound this second, was
  /// each feed speaking, and did its translated text advance. Called once a
  /// second while a session is open (ui/app.ts), whichever screen is up.
  ///
  /// The input counts as carrying sound above the gate floor — the level the
  /// operator has said is speech — or above the speech level Setup uses when
  /// the gate is off. It is SOUND, not speech: a level cannot tell a preacher
  /// from a song, which is why a feed that only fails this comparison is
  /// called quiet and not failed (lib/consoleView.QUIET_SPEECH_S).
  sampleActivity(): void {
    if (this.channels.length === 0) return;
    const now = this.now();
    // How many seconds this tick stands for. One, normally: a hidden Chrome
    // tab that is capturing a microphone was measured keeping its one-second
    // timer (lib/inputProbe). This is the guard for when a timer is slowed
    // anyway — another browser, a laptop waking from sleep, a frozen tab —
    // where a tick counted as one second would make "two minutes of sound"
    // take hours. The sample still only heard the last fraction of a second,
    // so it is an extrapolation, capped at SLOW_TICK_WEIGHT_S: small enough
    // that one cough is not amber and two are not a red reading "2 min of
    // sound". On that path a verdict can still take many minutes.
    const weight =
      this.lastSampleMs === null
        ? 1
        : Math.min(
            SLOW_TICK_WEIGHT_S,
            Math.max(1, Math.round((now - this.lastSampleMs) / 1000)),
          );
    this.lastSampleMs = now;
    // The probe reads the audio graph, so it answers behind another window
    // and on Settings; a screen's meter, when one is painting, adds to it.
    this.inputProbe.attach(this.inputStream);
    const probed = this.inputProbe.read();
    // A background tab stops painting the VU. Use the existing once-a-second
    // audio probe until the screen is measuring again. Never hold the last
    // speech level indefinitely when neither source can measure the input.
    if (now - this.meterAt > 250) {
      // The gate warning needs the same evidence as the level readout.
      if (probed !== null) this.noteInputLevel(probed);
      else this.meterDbfs = null;
    }
    const level =
      probed === null
        ? this.inputWindowPeakDbfs
        : Math.max(probed, this.inputWindowPeakDbfs ?? -Infinity);
    this.inputWindowPeakDbfs = null;
    const threshold = this.settings.inputFloorDb ?? SPEECH_LEVEL_DBFS;
    // A second nobody measured is not written to the trace and is counted
    // neither for nor against a feed.
    const sound = level !== null && level > threshold;
    if (level !== null) {
      this.speakerMeasuredMs = now;
      if (sound) this.speakerLastHeardMs = now;
      this.speakerTrace = noteActivity(this.speakerTrace, now, sound);
    }
    for (const channel of this.channels) {
      const until = channel.speakingUntilMs ?? channel.lastUtteranceAtMs ?? null;
      // A second of grace: the sample and the end of the audio are measured on
      // the same clock but not at the same instant.
      const speaking = until !== null && until >= now - 1000;
      this.feedTraces.set(
        channel,
        noteActivity(this.feedTraces.get(channel) ?? emptyTrace(), now, speaking),
      );
      // Text is compared, not counted: the pane is a window of lines that
      // scrolls, so "it changed since the last tick" is the honest reading.
      const lines = channel.captions.lines;
      const last = lines[lines.length - 1];
      const mark = last ? `${last.id}:${last.text.length}` : "";
      const wrote = mark !== "" && mark !== (this.captionMarks.get(channel) ?? "");
      this.captionMarks.set(channel, mark);
      if (channel.state.kind !== "live") this.feedLiveSinceMs.delete(channel);
      else if (!this.feedLiveSinceMs.has(channel)) this.feedLiveSinceMs.set(channel, now);
      this.countUnanswered(channel, sound, level !== null, wrote, weight);
    }
  }

  /// One tick of a feed's silence: clear it on audio or a hold, otherwise add
  /// what the tick showed — sound and stillness by the time the tick stands
  /// for, text by one — and write down a verdict the first time it is reached.
  ///
  /// "Speaking again" is logged only when AUDIO cleared it. A feed that
  /// failed, reconnected or was held has not recovered, and the state change
  /// in the log already says what happened to it.
  private countUnanswered(
    channel: ChannelHandle,
    sound: boolean,
    measured: boolean,
    wrote: boolean,
    weight: number,
  ): void {
    const name = geminiTargetName(channel.targetLanguage);
    const heard = this.heardUntilMs(channel);
    const held = this.unanswered.get(channel);
    const fresh = { heardMs: heard, soundS: 0, textS: 0, stillS: 0, logged: null };
    if (!held) {
      this.unanswered.set(channel, fresh);
      return;
    }
    if (heard !== null && (held.heardMs === null || heard > held.heardMs)) {
      if (held.logged !== null) {
        this.errorLog.record(this.now(), "state", `${name}: speaking again`);
      }
      this.unanswered.set(channel, fresh);
      return;
    }
    const kind = channel.state.kind;
    if (kind === "holding" || channel.holdWanted === true) {
      // Sound during a hold is not sound the feed failed to answer, and a hold
      // is how an operator tells the console a song is a song.
      this.unanswered.set(channel, fresh);
      return;
    }
    // Reconnecting, connecting, failed: nothing is added and nothing is
    // forgotten. A dead feed that reconnects is the same dead feed.
    if (kind !== "live") return;
    if (sound) {
      held.soundS += weight;
      held.stillS = 0;
    } else if (measured) {
      // Weighed exactly as sound is, by the same capped weight, so the two
      // are counted in one unit: on a slowed timer three quiet ticks make the
      // thirty seconds, and one breath (at most ten) cannot. Counted one per
      // tick while sound counted ten, the set-back never came on a slowed
      // timer and scattered noise there added up to a red.
      held.stillS += weight;
      // A real silence on the input sets back the progress toward red, so
      // scattered noise across a long quiet does not add up to one
      // (lib/consoleView QUIET_BREAK_S). It does not withdraw an amber
      // already said, and it never touches a red. One rule for every feed,
      // including one that has not spoken yet: before a service, scattered
      // sound must not add up either.
      const judged = held.logged === "dead" || held.logged === "text";
      if (held.stillS >= QUIET_BREAK_S && !judged) {
        held.soundS = held.logged === "quiet" ? QUIET_SPEECH_S : 0;
        held.stillS = 0;
      }
    }
    // One per tick, never the tick's weight. "The mark changed since the last
    // tick" is one observation however long ago that tick was, and text
    // ordinarily leads its audio by a moment: weighed as a minute it was a
    // false red on the one route that is meant to be proof.
    if (wrote) held.textS += 1;

    const facts = {
      kind,
      name,
      route: "",
      ...this.evidence(channel),
    };
    const level = isStalled(facts)
      ? "text"
      : isDead(facts)
        ? "dead"
        : isQuiet(facts)
          ? "quiet"
          : null;
    const rank = { quiet: 1, dead: 2, text: 3 } as const;
    if (level === null || (held.logged !== null && rank[held.logged] >= rank[level])) return;
    held.logged = level;
    if (level === "text") {
      this.errorLog.record(this.now(), "error", `${name}: translating, but no audio is coming out`);
    } else if (level === "dead") {
      this.errorLog.record(
        this.now(),
        "error",
        `${name}: silent through two minutes of sound on the input`,
      );
    } else {
      this.errorLog.record(this.now(), "device", `${name}: quiet while the input has sound`);
    }
  }

  /// When this feed's audio was last heard: the end of what it has been handed
  /// to play, never later than now. The rail's bars are drawn to the same
  /// moment, so a tile cannot read "8s ago" beside a bar that is still lit.
  private heardUntilMs(channel: ChannelHandle): number | null {
    const until = channel.speakingUntilMs ?? channel.lastUtteranceAtMs ?? null;
    return until === null ? null : Math.min(this.now(), until);
  }

  /// The counts the band reads (lib/consoleView FeedFacts).
  private evidence(channel: ChannelHandle): {
    unansweredSpeechS: number;
    textWithoutAudioS: number;
  } {
    const held = this.unanswered.get(channel);
    return { unansweredSpeechS: held?.soundS ?? 0, textWithoutAudioS: held?.textS ?? 0 };
  }

  /// How long since the input last carried sound — or null when it is not
  /// being measured right now, which is not the same as quiet (see
  /// lib/consoleView.sessionHealth). An input never heard this session has
  /// been quiet since it began.
  get speakerQuietS(): number | null {
    const now = this.now();
    if (this.speakerMeasuredMs === null || now - this.speakerMeasuredMs > 3000) return null;
    const since = this.speakerLastHeardMs ?? this.liveSinceMs ?? now;
    return (now - since) / 1000;
  }

  /// The band's reading, derived once here so the Live screen and the paired
  /// remote say the same sentence about the same state.
  get health(): SessionHealth {
    return sessionHealth(
      this.configuredFeedFacts(),
      { holding: this.isHolding, speakerQuietS: this.speakerQuietS },
      this.now(),
    );
  }

  /// The rail's rows: the speaker, then each configured feed in slot order.
  activityRows(): {
    speaker: TraceSpan[];
    feeds: TraceSpan[][];
    speakerBuckets: number[];
    feedBuckets: number[][];
  } {
    const now = this.now();
    return {
      speaker: traceSpans(this.speakerTrace, now),
      feeds: this.channels.map((c) => traceSpans(this.feedTraces.get(c) ?? emptyTrace(), now)),
      speakerBuckets: traceBuckets(this.speakerTrace, now, TRACE_BUCKETS),
      feedBuckets: this.channels.map((c) =>
        traceBuckets(this.feedTraces.get(c) ?? emptyTrace(), now, TRACE_BUCKETS),
      ),
    };
  }

  /// Which physical source feeds the meter, named as the operator reads it.
  get inputDeviceLabel(): string {
    const { deviceId } = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    if (deviceId === null) return "System default";
    return this.devices?.inputs.find((d) => d.deviceId === deviceId)?.label ?? deviceId;
  }

  // MARK: - The paired remote

  /// Devices currently mirroring this console. Zero when remote control is off.
  get remoteCount(): number {
    return this.remote?.connectedCount ?? 0;
  }

  /// The control room this console can be reached on, or null when remote
  /// control is off or its room has not opened yet. Settings reports the
  /// difference, because "no device has connected" and "the room never opened"
  /// are not the same news.
  get remoteRoom(): string | null {
    return this.remote?.room ?? null;
  }

  /// Open the control room, if the church has turned remote control on.
  ///
  /// Called on boot and whenever the setting changes — NOT from goLive, because
  /// a remote that only worked once somebody at the desk had already started
  /// the service would solve nothing: the desk is precisely where nobody is
  /// standing (see channel/remoteControl.ts).
  ///
  /// Not before the account has settled, either. On a deployment with
  /// accounts the room is opened with the sign-in's token, and a room asked
  /// for while the sign-in was still loading went out without one: the
  /// server answered "signed out", the room stopped itself, and nothing opened
  /// it again once the sign-in arrived. So a start asked for too early is
  /// remembered, and made when the account is signed in (or the deployment
  /// has no accounts at all) — see followAccountForRemote.
  startRemote(): void {
    this.remoteWanted = true;
    if (this.remote || !this.settings.remoteEnabled) return;
    const account = this.remoteAccountKey();
    if (account === null) return;
    this.remoteAccount = account;
    this.remoteRefused = null;
    const remote: RemoteControl = new RemoteControl({
      signal: this.signal,
      pairing: () => ({ room: this.settings.remoteRoom, key: this.settings.remoteKey }),
      snapshot: () => this.remoteSnapshot(),
      level: () => this.inputLevelDbfs,
      apply: (cmd) => this.applyRemoteCommand(cmd),
      // What this console calls itself on the device's header, so an iPad
      // paired with two churches' consoles can tell them apart. The church name
      // when there is an account, else the control room code — never nothing.
      name: () => {
        const state = this.account.state;
        return state.kind === "signed-in" ? state.church.name : this.settings.remoteRoom;
      },
      isLive: () => this.channels.length > 0,
      onEvent: (message) => {
        this.errorLog.record(this.now(), "state", message);
        this.emit();
      },
      onError: (message) => {
        this.errorLog.record(this.now(), "error", `remote: ${message}`);
        this.emit();
      },
      onChange: () => this.emit(),
      // Always on (2026-12-11), so a console whose organization cannot open
      // the room says so once, as a state line, not as an error at every boot.
      onRefused: (message, why) => {
        // In Settings, one plain sentence; the log keeps the line as said.
        this.remoteRefused =
          why === "no_plan"
            ? billingEnabled()
              ? "Remote control needs an active plan. Choose one under Account."
              : "This sign-in cannot open remote control right now. Check the organization under Account."
            : why === "not_signed_in"
              ? "Signed out. Sign in again to use remote control."
              : "Remote control needs this deployment's signalling store, which is not set up.";
        if (!this.roomRefusalsLogged.has(message)) {
          this.roomRefusalsLogged.add(message);
          this.errorLog.record(this.now(), "state", message);
        }
        this.emit();
      },
      everPaired: () => this.settings.remotePaired,
      onPaired: () => {
        this.settings.remotePaired = true;
      },
      pairingShown: () => this.remotePairingShown,
      onStopped: (why) => {
        // Only the CURRENT instance may clear itself. One the operator already
        // replaced (switched off and on again) can still hear back from a
        // request it sent before, and must not orphan its successor.
        if (this.remote !== remote) return;
        // Forgotten, so a later start is a real start rather than a no-op on
        // an instance that is no longer polling.
        this.remote = null;
        // A room another console holds can never be won back from this desk,
        // so a new one is minted and opened at once. A missing signalling
        // store is a deployment fault: retrying would only fail again.
        //
        // Once a minute at most: a fresh random code being taken too means
        // something other than bad luck (a misbehaving deployment), and a loop
        // of minting and claiming would only hammer it.
        if (why === "room_taken") {
          const now = this.now();
          if (this.remoteRemintedAtMs === null || now - this.remoteRemintedAtMs > 60_000) {
            this.remoteRemintedAtMs = now;
            this.settings.rotateRemoteRoom();
            this.startRemote();
          }
        }
        this.emit();
      },
    });
    this.remote = remote;
    remote.start();
  }

  /// Why the server last refused the control room, for Settings; null when
  /// it was not refused.
  remoteRefused: string | null = null;

  /// Whether Settings has the pairing code on screen. While it does, the
  /// control room polls at its normal pace even if nothing has ever paired.
  private remotePairingShown = false;
  setRemotePairingShown(shown: boolean): void {
    if (shown === this.remotePairingShown) return;
    this.remotePairingShown = shown;
    if (shown) this.remote?.nudge();
  }

  /// Something asked for the control room (the app shell, on boot). Until
  /// then a sign-in opens nothing: a test or a page that never wanted a remote
  /// must not start polling because an account arrived.
  private remoteWanted = false;
  /// Which account the control room was last (re)considered for, so a token
  /// refresh or a balance read — each an account change — does not reopen a
  /// room the server has just refused.
  private remoteAccount: string | null = null;

  /// Who may open the control room right now: the signed-in organization, or
  /// "no accounts" on a deployment without them. Null while the sign-in is
  /// loading, signed out, or anything else that would be refused.
  private remoteAccountKey(): string | null {
    const state = this.account.state;
    if (state.kind === "signed-in") return `church:${state.church.id}`;
    if (state.kind === "unconfigured") return "unconfigured";
    return null;
  }

  /// Opens the control room the moment the account is ready for it: on the
  /// first sign-in after boot, and again after any later sign-in — a room the
  /// server refused while signed out stopped itself, and is opened afresh by
  /// the sign-in that would now be accepted.
  private followAccountForRemote(): void {
    const key = this.remoteAccountKey();
    if (key === this.remoteAccount) return;
    this.remoteAccount = key;
    if (key !== null && this.remoteWanted && !this.remote) this.startRemote();
  }

  /// "Unpair all devices": a new key, and every device on the old one off now.
  ///
  /// Both halves, because the key alone only refuses the NEXT handshake. A
  /// device already connected would keep full control — End Session included
  /// — after the operator unpaired precisely to take that away.
  unpairRemotes(): void {
    this.settings.rotateRemoteKey();
    this.settings.remotePaired = false;
    this.remote?.unpairAll();
    this.errorLog.record(
      this.now(),
      "state",
      "remote: paired devices were unpaired — a new pairing code was minted",
    );
    this.emit();
  }

  stopRemote(): void {
    this.remoteWanted = false;
    if (!this.remote) return;
    this.remote.stop();
    this.remote = null;
    this.emit();
  }

  /// Everything a remote renders, in one object.
  ///
  /// Built here because only the store knows all of it, and assembled from the
  /// same getters the Live screen reads — `worstState`, `bandError`,
  /// `inputSilenceRisk`, `interpreterBleed`, `feedFacts` — rather than from a
  /// second reading of the underlying channels. The two surfaces say the same
  /// thing because they are looking at the same sentence, not because someone
  /// kept two copies in step.
  remoteSnapshot(): Omit<RemoteSnapshot, "t" | "atMs"> {
    const state = this.worstState;
    const facts = this.feedFacts();
    const views = feedViews(facts);
    const feeds: RemoteFeed[] = views.map((view, i) => {
      const fact = facts[i]!;
      return {
        ...view,
        language: fact.language,
        holding: fact.holding,
        ...(fact.onDemand ? { onDemand: true } : {}),
      };
    });
    // Captions per language rather than for the primary feed alone, so the
    // device can show any feed's words without a command round trip. Capped by
    // the console's own line count, so this is a handful of lines each.
    const captions: Record<string, CaptionLine[]> = {};
    for (const channel of [...this.channels, ...this.onDemandChannels]) {
      captions[channel.targetLanguage] = channel.captions.lines;
    }
    const now = this.now();
    const roundBuckets = (vals: number[]) => vals.map((v) => Math.round(v * 100) / 100);
    const activity =
      this.channels.length > 0
        ? {
            speaker: roundBuckets(traceBuckets(this.speakerTrace, now, 24)),
            feeds: Object.fromEntries(
              this.channels.map((c) => [
                c.targetLanguage,
                roundBuckets(traceBuckets(this.feedTraces.get(c) ?? emptyTrace(), now, 24)),
              ]),
            ),
          }
        : undefined;
    const extra = this.onDemandChannels;
    return {
      transport: {
        // The band's own sentence and level, so the device shows what the
        // booth shows instead of deriving a second opinion from the feeds.
        health: this.health,
        kind: state.kind,
        ...(state.kind === "reconnecting" ? { attempt: state.attempt } : {}),
        live: this.channels.length > 0,
        elapsedMs: this.liveSinceMs === null ? 0 : this.now() - this.liveSinceMs,
        error: this.bandError,
        holding: this.isHolding,
      },
      input: {
        floorDb: this.settings.inputFloorDb,
        peakDbfs: this.inputPeakDbfs,
        silenceRisk: this.inputSilenceRisk,
        bleed: this.interpreterBleed,
        device: this.inputDeviceLabel,
      },
      // A remote page left open across a deploy does not read `health`. It
      // does read this, so a feed the band calls SILENT (red) is silent here
      // too, rather than "Flowing" under a red tile on a device that cannot
      // know better. Nothing is added for a merely quiet feed. (That page
      // still says "Silent" of any feed 30 seconds without audio, as it
      // always has — outputTelemetry's own wall-clock reading.)
      output: {
        ...outputTelemetry(this.configuredFeedFacts(), this.now()),
        ...(this.health.level === "bad"
          ? { state: "silent" as const, detail: this.health.sentence }
          : {}),
        volume: this.volume,
      },
      feeds,
      listeners: {
        // A permanent code can still be displayed on standby or after a
        // refused claim. Only a running room can report a listener count.
        enabled: !this.sessionOpen || this.listenerRoom !== null,
        room: this.listenerRoom ?? this.settings.fixedRoomCode,
        count: this.listenerCount,
        extra:
          extra.length === 0
            ? null
            : `${extra.map((c) => geminiTargetName(c.targetLanguage)).join(", ")} — ` +
              `${extra.length}/${this.onDemandLimit} extra feeds`,
      },
      captions,
      ...(activity ? { activity } : {}),
      // Newest last, tail only: a remote is looking for what just happened, and
      // the whole log would be most of the snapshot's bytes.
      log: this.errorLog.entries.slice(-LOG_TAIL),
      // What a remote may ask this console to start, which is the same menu the
      // phones are offered minus what is already running. Empty while idle,
      // because a feed cannot exist without a session to hang off.
      startable:
        this.broadcast && this.broadcast.room !== null
          ? this.listenerLanguages()
              .filter((feed) => feed.onDemand === true)
              .map((feed) => ({ code: feed.code, name: feed.name }))
          : [],
      setup: this.remoteSetup(),
    };
  }

  /// The Settings → Sound and feed choices, for the remote's Setup block.
  private remoteSetup(): RemoteSetup {
    const devices = (list: { deviceId: string; label: string }[] | undefined) =>
      (list ?? []).map((d) => ({ id: d.deviceId, label: d.label }));
    return {
      inputs: devices(this.devices?.inputs),
      outputs: devices(this.devices?.outputs),
      inputId: this.settings.inputDeviceId,
      outputId: this.settings.outputDeviceId,
      inputChannel: this.settings.inputChannel,
      inputChannelCount: this.inputChannelCount,
      outputChannelCount: this.outputChannelCount,
      // Every listed feed, each enabled: the list has no switched-off slots.
      // A remote adds one by naming the next index (applyRemoteSetup).
      slots: this.settings.feeds.map((feed) => ({
        enabled: true,
        language: feed.targetLanguage,
        output: feed.output,
      })),
      listing: this.devices !== null ? "listed" : this.deviceError !== null ? "refused" : "pending",
    };
  }

  /// Setup changes from a remote, under the console's own Settings rules: not
  /// while live (they apply at the next Go Live, and Settings disables the
  /// same pickers), and only to a device or channel this console can see.
  private applyRemoteSetup(
    cmd: Extract<
      RemoteCommand,
      { do: "inputDevice" | "inputChannel" | "outputDevice" | "feed" | "refreshDevices" }
    >,
  ): string | null {
    // Refresh included: it re-opens the input and the output to count their
    // channels, which is not something a phone should do to the devices a
    // service is running on.
    if (this.channels.length > 0) return "end the session first — setup applies at the next Go Live";
    // A device change re-counts channels in the background. A channel picked
    // before that finishes would be checked against the previous device.
    if (this.devicesSettling) return "the console is still checking the last change — try again in a moment";
    if (cmd.do === "refreshDevices") {
      void this.loadDevices().catch(() => undefined);
      return null;
    }
    switch (cmd.do) {
      case "inputDevice":
      case "outputDevice": {
        const list = cmd.do === "inputDevice" ? this.devices?.inputs : this.devices?.outputs;
        if (cmd.id !== null && !list?.some((d) => d.deviceId === cmd.id)) {
          return "that device is not connected to the console — try Refresh";
        }
        void (cmd.do === "inputDevice" ? this.setInputDevice(cmd.id) : this.setOutputDevice(cmd.id)).catch(
          () => undefined,
        );
        return null;
      }
      case "inputChannel":
        if (cmd.ch !== null && cmd.ch >= this.inputChannelCount) {
          return `the input has ${this.inputChannelCount} channel(s)`;
        }
        this.setInputChannel(cmd.ch);
        return null;
      case "feed": {
        // The list: an index names a feed, `enabled: false` removes it, and
        // the index one past the end adds one.
        const feeds = this.settings.feeds;
        const adding = cmd.slot === feeds.length;
        const feed = feeds[cmd.slot];
        if (!feed && !adding) return "no such feed";
        // A removal names the language it means as well as the place, and is
        // refused if the place now holds another: positions shift on every
        // removal, so a double tap on Remove would otherwise take two feeds.
        if (cmd.enabled === false) {
          if (!feed) return "no such feed";
          if (cmd.lang === undefined) return "say which language to remove";
          if (feed.targetLanguage !== cmd.lang) return "that feed has changed — look again and retry";
          feeds.splice(cmd.slot, 1);
          this.settings.feeds = feeds;
          this.emit();
          return null;
        }
        // An edit names the language it expects in that place, for the same
        // reason: a list that shifted under the remote must not have the
        // wrong feed changed.
        if (feed) {
          // An add sent from a list that has since grown arrives with no
          // `cur` for a place that now holds a feed: the same stale list.
          if (cmd.cur === undefined) return "that feed has changed — look again and retry";
          if (feed.targetLanguage !== cmd.cur) return "that feed has changed — look again and retry";
        }
        if (cmd.lang !== undefined && !isGeminiTarget(cmd.lang)) {
          return "this build does not speak that language";
        }
        if (cmd.output !== undefined) {
          const offered = outputChannelOptions(this.outputChannelCount).map((o) => o.value);
          if (!offered.includes(cmd.output)) return "the output device has no such channel";
        }
        const language =
          cmd.lang ??
          feed?.targetLanguage ??
          GEMINI_TARGETS.find((t) => !feeds.some((f) => f.targetLanguage === t.code))?.code;
        if (language === undefined) return "every language is already a feed";
        if (feeds.some((f, i) => i !== cmd.slot && f.targetLanguage === language)) {
          return "that language is already a feed";
        }
        const next = { targetLanguage: language, output: cmd.output ?? feed?.output ?? "device" };
        if (adding) feeds.push(next);
        else feeds[cmd.slot] = next;
        this.settings.feeds = feeds;
        this.emit();
        return null;
      }
    }
  }

  /// One command from a paired remote. Returns null when it went through, or
  /// the refusal in words the operator can act on.
  ///
  /// EVERY RULE IS THE STORE'S, not the remote's. A control surface that
  /// decided for itself whether Go Live was allowed would be a second copy of
  /// the console's readiness logic, running on a device a week behind — so the
  /// remote may ASK for anything, and this is the one place that answers. The
  /// refusals are worded for the person holding the iPad, because that is who
  /// reads them.
  applyRemoteCommand(cmd: RemoteCommand): string | null {
    switch (cmd.do) {
      case "arm":
        if (!this.canOperate) return "this console has no API key selected";
        if (this.channels.length > 0) return "already live";
        // The outputs would open on the new device with the old one's channels.
        if (this.devicesSettling) return "the console is still checking its audio devices — try again in a moment";
        this.goLive();
        // goLive refuses in one more case it does not report as a throw: every
        // enabled slot naming a language this build cannot speak. It logs each
        // one, so the remote's own log pane shows why nothing started.
        return this.channels.length > 0 ? null : "no feed could be started — see the log";
      case "end":
        if (this.channels.length === 0) return "not live";
        this.stopLive();
        return null;
      case "hold":
        if (this.channels.length === 0) return "not live";
        this.setHold(cmd.on);
        return null;
      case "volume":
        this.setVolume(cmd.v);
        return null;
      case "gate":
        this.setInputFloorDb(cmd.db);
        return null;
      case "listeners":
        // For this session only, like the Live screen's Close room: phones
        // are always on, so nothing is saved and the next Go Live opens the
        // room again.
        if (cmd.on) {
          if (this.channels.length === 0) return "not live";
          if (this.listenerRoom !== null) return "the room is already open";
          this.startListeners();
          return null;
        }
        if (this.listenerRoom === null) return "the room is not open";
        this.closeRoom();
        return null;
      case "startFeed": {
        if (this.channels.length === 0) return "not live";
        // An extra feed plays to phones only. With the room closed it would
        // bill until End Session with nobody able to hear it, and nothing
        // would ever reap it: the sweep runs on the room's own tick.
        if (!this.broadcast || this.broadcast.room === null) {
          return "the phone room is closed — open it first";
        }
        if (!isGeminiTarget(cmd.lang)) return "this build does not speak that language";
        if (this.onDemand.has(cmd.lang)) return "already running";
        if (this.channels.some((c) => c.targetLanguage === cmd.lang)) {
          return "a configured feed already speaks it";
        }
        if (this.onDemandHeadroom <= 0) {
          return `the extra-feed limit (${this.onDemandLimit}) is reached`;
        }
        // Not awaited: starting a feed is a fresh engine session and takes
        // seconds, and the ack is about whether the request was accepted. The
        // feed's own tile reports how it goes, on both surfaces.
        void this.startOnDemandFeed(cmd.lang);
        return null;
      }
      case "inputDevice":
      case "inputChannel":
      case "outputDevice":
      case "feed":
      case "refreshDevices":
        return this.applyRemoteSetup(cmd);
    }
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
    // Every feed, each against its own last-logged pair, and named: the log
    // is read after the service to explain it, and "reconnecting" is only an
    // explanation when it says which language.
    for (const channel of [...this.channels, ...this.onDemandChannels]) {
      const seen = this.lastLogged.get(channel) ?? { kind: null, error: null };
      const name = geminiTargetName(channel.targetLanguage);
      if (channel.state.kind !== seen.kind) {
        seen.kind = channel.state.kind;
        this.errorLog.record(this.now(), "state", `${name}: ${this.describeState(channel.state)}`);
      }
      if (channel.lastError && channel.lastError !== seen.error) {
        seen.error = channel.lastError;
        this.errorLog.record(this.now(), "error", `${name}: ${channel.lastError}`);
      }
      this.lastLogged.set(channel, seen);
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

/// Ordering for `worstState`: what the band must show when feeds disagree.
const STATE_SEVERITY: Record<TranslationState["kind"], number> = {
  idle: 0,
  live: 1,
  holding: 2,
  connecting: 3,
  reconnecting: 4,
  failed: 5,
};

/// How long a phone's join waits for a LIVE slot's tap. Short on purpose: a
/// live feed's graph is already built, so its tap is a formality, and this
/// wait sits in series with the on-demand start (ON_DEMAND_START_TIMEOUT_MS)
/// inside the phone's 25-second answer window (listen.ts ANSWER_TIMEOUT_MS).
/// The two together must leave that window room for the ICE exchange.
const LISTENER_FEED_WAIT_MS = 4000;
