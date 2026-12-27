import { billingEnabled } from "../lib/site";
import { ClockWatch, dbToGain, faderToGain, HOUSE_TRIM_DB } from "../lib/audioMath";
import { CaptionBuffer } from "../lib/captionBuffer";
import { resolveGeminiLiveModel, type GeminiLiveModelId } from "../lib/geminiModels";
import {
  buildAudioChunk,
  buildGeminiSetup,
  CAPTURE_WORKLET_SOURCE,
  defaultGeminiLiveModel,
  floatToPcm16Base64,
  GEMINI_INPUT_RATE,
  GEMINI_OUTPUT_RATE,
  geminiTokenWsUrl,
  geminiWsUrl,
  isGeminiTarget,
  parseGeminiMessage,
  pcm16Base64ToFloat,
  planReconnect,
  STALLED_RETRY_MS,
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
import type { TranscriptRole } from "../lib/transcripts";
import type { ChannelHandle } from "../ui/store";
import { captureConstraintsFor } from "./audioDevices";
import { extractInputChannel, type ExtractedInput } from "./channelExtract";
import type { OutputRouter } from "./outputRouter";

/// The Gemini Live Translate engine, browser side — and since 2026-08-20 the
/// only engine there is. Speech in, translated speech out over one WebSocket.
/// Lost the 2026-07-31 benchmark on code-switched bilingual audio, but
/// WON the 2026-08-09 re-benchmark on clean single-language English (the
/// conference condition) on translation quality. The benchmark summary was
/// removed from the tree.
///
/// Runs one feed per instance; simultaneous languages are N instances, each
/// its own WebSocket session (the API takes exactly one targetLanguageCode
/// per session), routed to its own output channel via the shared router.
/// Sessions are capped by the server and reconnect themselves (handleDrop).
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
  /// Included time: a one-session Gemini token from /api/gemini-token, asked
  /// for only when there is no own key. Resolves null when the organization
  /// has no time left; rejects when the server could not be reached (retried)
  /// or with `permanent` set when retrying cannot help (said once).
  includedToken?: () => Promise<IncludedGrant | null>;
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
  /// Optional 0–3 spoken-language hints composed ahead of the glossary inside
  /// systemInstruction (empty = auto-detect with no hint).
  roomLanguages?: readonly string[];
  /// Which Live translate model to open, read at connect time like the key.
  /// Absent, blank, or not on the allowlist means the deployment default
  /// (Gemini 4 unless VITE_GEMINI_LIVE_MODEL names another allowlisted id). The
  /// setup message never carries a string that is not on the allowlist.
  model?: () => string | null;
  onDiag?: (message: string) => void;
  /// The words themselves, for an operator who chose to keep a transcript
  /// (lib/transcripts.ts): each delta with the model that wrote it, and null
  /// when a connection ends and what comes next is not its continuation.
  /// Absent, nothing is kept.
  onTranscript?: (part: { role: TranscriptRole; text: string; model: string } | null) => void;
  /// How many caption lines to keep for this feed's pane; the buffer's own
  /// default when absent. The Settings control for this was wired to storage
  /// and synced between laptops for two weeks before anything read it.
  captionLines?: number;
}

/// ~250 ms of input per socket message: small enough to stay conversational,
/// large enough that a background-tab timer throttle can't starve the stream.
const SEND_BATCH_SAMPLES = GEMINI_INPUT_RATE / 4;

/// How long after sending the setup message to wait for the server to accept
/// it before treating the socket as dropped. A healthy acknowledgement is one
/// round trip; a socket that opens and never acknowledges used to sit on
/// ON AIR indefinitely with nothing coming back.
const SETUP_ACK_TIMEOUT_MS = 10000;

/// The WebSocket close code Gemini uses for a setup it does not understand.
/// The only close that means "the model refused a field" — every other code
/// before the acknowledgement is a network or server problem, and must not be
/// read as a refusal.
const CLOSE_UNSUPPORTED_DATA = 1007;

let nextOwnerId = 0;

export class GeminiChannel implements ChannelHandle {
  readonly captions: CaptionBuffer;
  // A single short input phrase for the booth. Never part of translated
  // captions, their history, the remote snapshot or the event log.
  private readonly source = new CaptionBuffer(1, 1);
  get speakerLine() {
    return this.source.lines[0];
  }

  lastError: string | null = null;
  targetLanguage: string;
  onChange: (() => void) | null = null;
  /// Output telemetry (see ChannelHandle): what the room has actually been
  /// given, as opposed to what the recognizer thinks it heard. Derived from the
  /// arriving audio in lib/spokenAudio.ts — this engine reports no turn
  /// boundary — and counted for BOTH playback paths, routed and whole-device.
  utterancesSpoken = 0;
  lastUtteranceAtMs: number | null = null;
  /// When the audio received so far will have finished playing (see
  /// ChannelHandle.speakingUntilMs).
  speakingUntilMs: number | null = null;

  private _state: TranslationState = { kind: "idle" };
  /// stop() and handleDrop() bump this; start() re-checks after every await, so
  /// a session torn down mid-handshake cannot come back to life — and cannot
  /// tear down the session that replaced it.
  private startEpoch = 0;
  /// Which feed this is, for the shared router. Two feeds on the same output
  /// (both "whole device", say) used to share one queue, one resampler and one
  /// listener tap under the router's spec-only key: their audio interleaved
  /// through a single filter, each waited behind the other's chunks, and phones
  /// heard both languages. Unique per instance rather than per language so two
  /// slots on one language stay apart too.
  private readonly owner = `feed${++nextOwnerId}`;
  /// The operator's Hold, remembered across reconnects. `holding` is a socket
  /// state and the socket is replaced every ~10 minutes; without this a hold
  /// that outlived the session cap came back live and translating with nobody
  /// having pressed anything.
  private holdRequested = false;
  /// Watchdog between sending the setup and hearing it accepted.
  private setupTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAtMs = 0;
  private diagBudget = 8;
  private ws: WebSocket | null = null;
  private rawStream: MediaStream | null = null;
  private extracted: ExtractedInput | null = null;
  private gate: NoiseGate | null = null;
  private captureContext: AudioContext | null = null;
  /// The whole-device playback graph. CHANNEL-lifetime, not socket-lifetime:
  /// built on the first start, kept across every reconnect, closed only by
  /// stop() (or a give-up). A phone's track comes off `listenerTap` exactly
  /// once, when it joins; a graph rebuilt per socket handed every phone already
  /// listening an ended track, and a phones-only feed went silent for the rest
  /// of the service at its first session cap, with nothing in the booth able
  /// to hear that it had.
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
  /// Set when the reconnect ladder ran out; cleared when the feed goes live
  /// again or is stopped. While set, every failure schedules another retry.
  private stalled = false;
  /// Whether this socket asked for the session cap to be lifted, and whether
  /// the model has already refused it. Per-channel and sticky: once refused we
  /// never ask again for the life of the feed.
  private askedToLiftCap = false;
  /// The model the current socket was opened on. Held rather than read again:
  /// the setting can change under a running session (an account sync), and the
  /// log and transcript must name the model that did the work.
  private socketModel: GeminiLiveModelId | null = null;
  /// Whether the current session runs on included time rather than own key.
  private onIncluded = false;
  private capLiftRefused = false;
  /// An included-time token that was paid for and never presented to an open
  /// socket (the socket never opened, or the microphone failed first). It is
  /// used by the next start() while Google will still open a session with it,
  /// instead of buying another slice for a connection that never happened.
  private spareGrant: { grant: IncludedGrant; at: number } | null = null;
  /// Slices bought since this feed was last live, and when the last one was.
  /// Every start() used to buy a fresh ten-minute slice, and the reconnect
  /// ladder never stops — so an outage at Google's end spent the whole balance
  /// in minutes on sessions that never ran (found in review, 2026-11-11).
  private unpaidSlices = 0;
  private lastSliceAtMs = 0;
  /// When the slice of included time this feed last bought runs out; null on
  /// the organization's own key and before the first purchase.
  private paidUntil: number | null = null;

  /// When the feed entered the state it is in now (see `canRestart`).
  private stateSinceMs = 0;
  /// Set by the console while no phone is on this (on-request) feed.
  private unattended = false;
  setUnattended(unattended: boolean): void {
    this.unattended = unattended;
  }

  /// See ChannelHandle.paidUntilMs: what lets the console run an empty
  /// on-request feed to the end of a slice it has already paid for.
  get paidUntilMs(): number | null {
    return this.paidUntil;
  }

  constructor(private readonly deps: GeminiDeps) {
    this.targetLanguage = deps.targetLanguage;
    this.captions = new CaptionBuffer(deps.captionLines);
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
    // A slow retry pending on a failed feed (handleDrop's give-up) is
    // superseded by any start, including that retry's own.
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const epoch = ++this.startEpoch;
    this.setState({ kind: "connecting" });
    // What the last attempt died of, without the suffixes this channel adds.
    const previousError = this.lastError?.split(" — ")[0] ?? null;
    this.lastError = null;
    // Close the line, keep the pane. A reconnect every ~10 minutes is ordinary
    // operation here, and wiping the captions each time made a routine event
    // look like a fault to anyone reading along.
    this.captions.closeLine();
    this.keep(null);
    // A reconnected feed only takes over the speaker row after fresh words.
    this.source.reset();
    this.playbackReady = new Promise((resolve) => {
      this.playbackReadyResolve = resolve;
    });
    try {
      // The organization's own key, or else a slice of its included time.
      const apiKey = this.deps.apiKey();
      // Before the token is asked for, because a token is locked to a model.
      const model = (this.socketModel = this.wantedModel());
      let grant: IncludedGrant | null = null;
      this.onIncluded = false;
      // On its own key from here on (billed by use): whatever slice an
      // earlier socket bought is no longer what this feed is running on.
      if (apiKey) this.paidUntil = null;
      if (!apiKey) {
        if (!this.deps.includedToken) {
          throw new SetupFault("No Gemini API key selected — add your organization's key in Settings.");
        }
        // Decided before the microphone is touched, so a paused feed holds
        // nothing while it waits.
        const spareLive = this.spareGrant !== null && Date.now() - this.spareGrant.at < GRANT_REUSE_MS;
        if (!spareLive && this.mustWaitToBuy()) throw this.pausedFault(previousError);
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
      this.extracted = extractInputChannel(
        rawStream,
        this.deps.inputChannel,
        (message) => this.diag(message, true),
        this.deps.inputChannelCount,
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

      // Included time is bought HERE — after the microphone and the gate,
      // immediately before the socket it is for. Bought first, a microphone
      // that was unplugged or refused cost a ten-minute slice per attempt for
      // a session that could never have started.
      if (!apiKey) {
        const spare = this.spareGrant;
        this.spareGrant = null;
        let boughtAt = Date.now();
        if (spare && Date.now() - spare.at < GRANT_REUSE_MS) {
          grant = spare.grant;
          boughtAt = spare.at;
        } else {
          // Asked again, now that the microphone has taken its time: a spare
          // that expired meanwhile must not slip a purchase past the wait.
          if (this.mustWaitToBuy()) throw this.pausedFault(previousError);
          try {
            grant = await this.deps.includedToken!();
          } catch (e) {
            // A deployment that is not set up for included time is a fact,
            // not a blip: said once, not retried every few seconds.
            if (e instanceof Error && (e as { permanent?: boolean }).permanent) throw e;
            // Something the operator can put right while the session runs
            // (signed out): FAILED, and asked again on the slow timer.
            if (e instanceof Error && (e as { retryLater?: boolean }).retryLater) {
              throw new OperatorFault(e.message);
            }
            // Our server or the network, not this channel: a drop, retried.
            throw new SocketNeverOpened("could not reach the included-time service");
          }
          if (grant) {
            this.unpaidSlices += 1;
            this.lastSliceAtMs = boughtAt;
            this.paidUntil = boughtAt + grant.seconds * 1000;
          }
        }
        if (!grant) {
          throw new SetupFault(
            billingEnabled()
              ? "Included translation time is used up — add your organization's own key in Settings, or ask us for more time."
              : "Included translation time is used up — add your organization's own key in Settings.",
          );
        }
        // Held as spare until a socket actually opens with it (below).
        this.spareGrant = { grant, at: boughtAt };
        if (this.cancelled(epoch)) return;
        this.onIncluded = true;
        if (grant.remaining < INCLUDED_WARN_SECONDS) {
          this.diag(
            grant.remaining > 0
              ? `included time: ${Math.floor(grant.remaining / 60)} min left after this session — ` +
                (billingEnabled() ? "top up before it runs out" : "add your organization's own key before it runs out")
              : `included time: this is the last of it (${Math.round(grant.seconds / 60)} min) — the feed stops when it ends`,
            true,
          );
        }
      }

      // Socket first, then audio: setup must be acknowledged before chunks.
      const ws = new WebSocket(
        grant
          ? geminiTokenWsUrl(grant.token)
          : this.deps.wsUrl
            ? `${this.deps.wsUrl}?key=${encodeURIComponent(apiKey!)}`
            : geminiWsUrl(apiKey!),
      );
      this.ws = ws;
      // ArrayBuffer rather than Blob: a Blob has to be read asynchronously, and
      // audio chunks scheduled in the order those reads happened to resolve —
      // not the order they arrived. A buffer decodes synchronously, so arrival
      // order is playback order by construction.
      ws.binaryType = "arraybuffer";
      ws.onclose = (e) => {
        if (this._state.kind === "idle") return; // our own stop()
        if (this.ws !== ws) return; // a socket already replaced
        this.handleDrop(
          `Gemini socket closed (${e.code}${e.reason ? ` ${e.reason}` : ""})`,
          e.code,
        );
      };
      ws.onmessage = (e) => {
        // A message from a socket this channel has moved on from — it cannot
        // be allowed to flip state or schedule audio for the current one.
        if (this.ws !== ws) return;
        this.onSocketMessage(e.data as string | ArrayBuffer);
      };

      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          // Presented: the token's one use is spent whatever happens next.
          if (grant && this.spareGrant?.grant === grant) this.spareGrant = null;
          resolve();
        };
        ws.onerror = () => reject(new SocketNeverOpened("Gemini socket failed to connect"));
        setTimeout(() => reject(new SocketNeverOpened("Gemini socket open timed out")), 15000);
      });
      if (this.cancelled(epoch)) {
        // stop() closed this.ws; a drop mid-handshake only nulled it. Either
        // way an open socket nobody owns is a billed session, so close it.
        closeQuietly(ws);
        return;
      }
      // Ask for the duration cap to be lifted unless this model has already
      // refused; handleDrop watches for that refusal and clears the flag.
      this.askedToLiftCap = !this.capLiftRefused;
      ws.send(
        JSON.stringify(
          buildGeminiSetup(
            this.targetLanguage,
            model,
            this.deps.glossary ?? null,
            { liftSessionCap: this.askedToLiftCap, roomLanguages: this.deps.roomLanguages },
          ),
        ),
      );

      await this.startCapturePump(engineStream);
      if (this.cancelled(epoch)) return;
      await this.ensurePlayback();
      if (this.cancelled(epoch)) return;

      // Not live yet. The graph is built and the setup sent, but nothing goes
      // up the socket until the server says the setup was accepted — that is
      // `setupComplete` in onSocketMessage, where this feed turns live and the
      // reconnect ladder is paid off. Declaring live here, one round trip
      // early, meant a setup the model refused (it closes 1007 on any field it
      // does not know) still counted as a successful connect, reset the
      // ladder, and reconnected at 0 ms forever without ever reaching FAILED.
      this.setupTimer = setTimeout(() => {
        this.setupTimer = null;
        // Still `connecting` means the acknowledgement never came: goLive()
        // is the only way out of that state on a socket that stays open.
        if (this.cancelled(epoch) || this._state.kind !== "connecting") return;
        this.handleDrop("Gemini never acknowledged the setup");
      }, SETUP_ACK_TIMEOUT_MS);
    } catch (e) {
      // A stop() or a drop that arrived mid-handshake has already released
      // everything this attempt held and may own a replacement by now; tearing
      // down here would take the new session's mic with it.
      if (this.cancelled(epoch)) return;
      // A socket that never opened is a DROP, not a failure of this channel:
      // the network is down or the service is unreachable, and the reconnect
      // ladder exists for exactly that. It must go through handleDrop rather
      // than to FAILED, because a reconnect attempt made while the wifi is
      // still out fails to connect too — and ending the ladder there left the
      // feed dead for the rest of the service the first time the room's wifi
      // blinked for twenty seconds. (The browser fires `close` right after
      // `error`, but this catch runs first and closeQuietly below silences it,
      // so the drop has to be raised by hand.)
      if (e instanceof SocketNeverOpened) {
        this.handleDrop(e.message);
        return;
      }
      // Anything else is local — no key, no microphone, a graph that would not
      // build — and no amount of retrying fixes it. The socket may have opened
      // before it failed; left open it is a billed session with no feed, and
      // its eventual close would arrive as a drop on a channel that already
      // reported failure.
      closeQuietly(this.ws);
      this.ws = null;
      this.releaseEverything();
      const reason = e instanceof Error ? e.message : "Gemini start failed";
      // Retries that would only spend included time are paused, not ended:
      // FAILED on the band, asked again on the slow timer, bought again only
      // once the probe interval has passed.
      if (e instanceof IncludedPaused) {
        this.stalled = true;
        this.failStalled(reason, false);
        return;
      }
      if (e instanceof OperatorFault) {
        this.stalled = true;
        this.failStalled(reason);
        return;
      }
      // Except on a feed that is already retrying after an outage: a USB
      // interface that blinked during one retry must not end the retries.
      if (this.stalled) {
        this.failStalled(reason);
        return;
      }
      // Or on a feed that was live and is coming back from a routine drop.
      // The microphone is released and re-acquired on every reconnect — about
      // every ten minutes — and an interface that was busy for that one
      // moment used to end the feed for the rest of the service. A fault of
      // SETUP (no key, no time left) is still said once: retrying cannot fix it.
      const permanent =
        e instanceof SetupFault ||
        (e as { permanent?: boolean } | null)?.permanent === true ||
        // The browser was told not to give this page the microphone. Asking
        // again gets the same answer until somebody changes the permission.
        (e as { name?: string } | null)?.name === "NotAllowedError";
      if (this.reconnectAttempt > 0 && !permanent) {
        this.handleDrop(reason);
        return;
      }
      this.lastError = reason;
      this.setState({ kind: "failed", message: this.lastError });
    }
  }

  /// Whether the next slice has to wait. The first few are bought as fast as
  /// the reconnect ladder asks; after that each waits a little longer than
  /// the last, up to UNPAID_GAP_MAX_MS. Silence is the failure this product
  /// exists to prevent, so the wait is kept SHORT: it bounds what an outage
  /// at Google's end can spend without leaving a language dark for long
  /// after the service is back.
  private mustWaitToBuy(): boolean {
    const over = this.unpaidSlices - FREE_UNPAID_SLICES;
    if (over < 0) return false;
    const gap = Math.min(UNPAID_GAP_BASE_MS * 2 ** over, UNPAID_GAP_MAX_MS);
    return Date.now() - this.lastSliceAtMs < gap;
  }

  private pausedFault(previousError: string | null): IncludedPaused {
    return new IncludedPaused(
      `${previousError ?? "The translation service is not answering"} — waiting before spending more included time; trying again within a few minutes`,
    );
  }

  /// The server accepted the setup: this socket is now a session.
  private goLive(): void {
    this.clearSetupTimer();
    this.startedAtMs = Date.now();
    // A session that reached live paid off whatever backoff got us here, so
    // the NEXT drop starts its ladder from the bottom again. Gemini's duration
    // cap fires every ~10 min forever; without this reset the delays would
    // compound until the gap was minutes long.
    this.reconnectAttempt = 0;
    this.stalled = false;
    this.unpaidSlices = 0;
    this.setState({ kind: this.holdRequested ? "holding" : "live" });
    const hints = [
      ...new Set((this.deps.roomLanguages ?? []).map((c) => c.trim()).filter(isGeminiTarget)),
    ];
    const source = hints.length > 0 ? `hint(${hints.join(",")})` : "auto";
    this.diag(
      `live: ${source}→${this.targetLanguage} ` +
        `model=${(this.socketModel ?? this.wantedModel()).replace("models/", "")} ` +
        `path=${
          this.deps.router
            ? `router(${this.deps.output?.mode}:${this.deps.output?.base})`
            : this.deps.listenersOnly
              ? "phones-only"
              : "whole-device"
        } ` +
        `auth=${this.onIncluded ? "included" : "own-key"}${this.deps.glossary ? " glossary" : ""}` +
        `${this.askedToLiftCap ? " cap-lifted" : ""}${this.holdRequested ? " (held)" : ""}`,
      true,
    );
  }

  private wantedModel(): GeminiLiveModelId {
    return resolveGeminiLiveModel(this.deps.model?.(), defaultGeminiLiveModel());
  }

  /// Hand words to the transcript. It observes a message the feed was already
  /// receiving, so nothing it does may reach the socket's message loop.
  private keep(role: TranscriptRole | null, text = ""): void {
    try {
      this.deps.onTranscript?.(
        role === null ? null : { role, text, model: this.socketModel ?? this.wantedModel() },
      );
    } catch {
      /* the transcript is a convenience; the translation is not */
    }
  }

  /// Let go of the current socket, closing it if it is still open. A drop
  /// raised by the socket's own close finds it already dead and this is a
  /// no-op; a drop raised by the setup watchdog or a give-up finds it OPEN —
  /// a session Google is billing for, whose later events the `this.ws !== ws`
  /// guards would swallow — so nulling the field alone would leak it. Nulled
  /// so the capture pump stops offering it audio.
  private dropSocket(): void {
    closeQuietly(this.ws);
    this.ws = null;
  }

  private clearSetupTimer(): void {
    if (this.setupTimer !== null) clearTimeout(this.setupTimer);
    this.setupTimer = null;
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
  private handleDrop(message: string, code?: number): void {
    if (this.reconnectTimer !== null) return; // one restart per drop
    // Nobody is on this feed (see setUnattended): a reconnect would buy
    // another slice of included time, or open another billed session, for no
    // listener. It ends here; the console removes it, and a phone that asks
    // for the language again starts it fresh.
    if (this.unattended) {
      this.diag(`${message} — nobody listening, not reconnecting`, true);
      this.stop();
      return;
    }
    this.clearSetupTimer();
    this.lastError = message;

    // Closed 1007 before the setup was ever acknowledged, having asked for the
    // cap lift: the model refused the field (1007 is what it sends for
    // anything it does not know). Drop the request for good and come straight
    // back on the field-verified baseline. The ladder is reset rather than
    // advanced — this is a self-correcting first connect, not a failure to
    // back off from, and it can only happen once because capLiftRefused is
    // sticky. The code matters: a wifi blip during the first handshake closes
    // 1006, and reading that as a refusal put the session cap back for the
    // whole service on a model that accepts the field.
    // "Before the acknowledgement" is the state itself: a socket that was
    // acknowledged went live, and only a live socket is ever reconnecting.
    if (code === CLOSE_UNSUPPORTED_DATA && this.askedToLiftCap && this._state.kind === "connecting") {
      this.capLiftRefused = true;
      this.reconnectAttempt = 0;
      this.diag(`${message} — model refused contextWindowCompression, retrying without it`, true);
    }

    const plan = planReconnect(this.reconnectAttempt);
    if (plan.kind === "giveUp") {
      this.diag(`${message} — giving up after ${this.reconnectAttempt} attempts`, true);
      // A failed feed holds no mic (the tab's recording indicator would
      // otherwise stay lit on a dead feed) and no socket. It KEEPS its
      // playback graph: phones took their track off `listenerTap` once, when
      // they joined, and are still connected to it. Closing it here meant a
      // feed that came back on its own came back to phones holding an ended
      // track — LIVE in the booth, silence in every ear. stop() closes it.
      this.startEpoch += 1;
      this.dropSocket();
      this.releaseEverything();
      this.stalled = true;
      this.failStalled(message);
      return;
    }
    const { attempt, delayMs } = plan;
    this.reconnectAttempt = attempt;
    // Cancel any start() still in flight for the dead socket. Without this a
    // handshake interrupted by the drop would resume after the replacement had
    // acquired the mic, throw on its own closed context, and release the
    // replacement's capture on the way out: ON AIR, with no input.
    this.startEpoch += 1;
    this.dropSocket();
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

  /// FAILED on the band, but not abandoned: retried every STALLED_RETRY_MS
  /// for as long as it stays failed, so a network that comes back brings the
  /// feed back — and, because the playback graph is kept, its phones too —
  /// without anyone in the booth. End (stop()) clears the retry.
  private failStalled(reason: string, sayRetry = true): void {
    this.lastError = sayRetry ? `${reason} — retrying every ${STALLED_RETRY_MS / 1000} s` : reason;
    this.setState({ kind: "failed", message: this.lastError });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._state.kind !== "failed") return;
      if (sayRetry) this.diag("retrying a failed feed", true);
      void this.start();
    }, STALLED_RETRY_MS);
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
  ///
  /// Built once per channel (see `playContext`): a reconnect finds the graph
  /// from the last session and keeps it, so the phones tapped off it keep
  /// hearing the feed.
  private async ensurePlayback(): Promise<void> {
    if (this.deps.router) {
      this.playbackReadyResolve?.();
      this.playbackReadyResolve = null;
      return;
    }
    if (this.playContext) {
      await this.playContext.resume().catch(() => {});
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
    gain.gain.value = faderToGain(this.volume);
    // The one line that decides whether this feed is audible in the building.
    // Left unconnected, the graph is still rendered — listenerStream() hangs a
    // MediaStreamDestination off this same gain, and that IS a destination, so
    // the context pulls the chain for the phones without a speaker hearing it.
    // The house trim goes on that line only, so the phones' tap off `gain`
    // skips it (see HOUSE_TRIM_DB).
    if (!this.deps.listenersOnly) {
      const house = context.createGain();
      house.gain.value = dbToGain(HOUSE_TRIM_DB);
      gain.connect(house).connect(context.destination);
    }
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
    if (router && output) return router.listenerStream(output, this.owner);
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

  private onSocketMessage(data: string | ArrayBuffer): void {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    for (const event of parseGeminiMessage(parsed)) {
      switch (event.kind) {
        case "inputDelta":
          if (this._state.kind === "live") {
            this.watchSource(event.text);
            this.keep("heard", event.text);
            // The console tick and translated deltas already repaint the
            // screen. Don't notify every subscriber on each input syllable.
            this.source.applyDelta(event.text);
            const line = this.speakerLine;
            if (line && line.text.length > 512) {
              line.text = "…" + Array.from(line.text.slice(-512)).slice(-240).join("");
            }
          }
          break;
        case "outputDelta":
          if (this._state.kind === "live") {
            this.captions.applyDelta(event.text);
            this.keep("said", event.text);
            this.notify();
          }
          break;
        case "audio":
          if (this._state.kind === "live") this.schedule(pcm16Base64ToFloat(event.base64));
          break;
        case "setupComplete":
          // Proof the setup was accepted whole — including the cap lift, if we
          // asked for it. handleDrop reads this to tell a refused field apart
          // from a session that simply ran its course. Only a connecting
          // socket can go live off it: anything else is a stray.
          if (this._state.kind === "connecting") this.goLive();
          break;
        case "goAway":
          // The server's notice that it will hang up: the session cap. The
          // close that follows is handled as a drop; this just puts the
          // warning in the log ahead of it, so the two read as one event.
          this.diag(
            `server ending the session${event.timeLeft ? ` in ${event.timeLeft}` : ""}`,
            true,
          );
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

  private clockWatch = new ClockWatch();
  /// One log line per stalled-output episode, not one per dropped chunk.
  private outputStalled = false;

  private schedule(samples: Float32Array): void {
    const { router, output } = this.deps;
    if (router && output) {
      // Counted only if the router took it: a router with no audio context
      // drops the chunk, and counting it would report a silent feed as Flowing.
      if (router.schedulePcm(samples, GEMINI_OUTPUT_RATE, output, this.owner)) {
        this.noteSpoken(samples.length);
      }
      return;
    }
    const context = this.playContext;
    const gain = this.playGain;
    if (!context || !gain || samples.length === 0) return;
    // Not playing: dropped rather than piled up to play minutes late when the
    // device returns. Judged on evidence that the clock has stopped (see
    // ClockWatch), never on how long the queue is.
    const playState = context.state as string;
    if (
      playState === "suspended" ||
      playState === "interrupted" ||
      this.clockWatch.stalled(context.currentTime, Date.now())
    ) {
      void context.resume().catch(() => {});
      if (!this.outputStalled) {
        this.outputStalled = true;
        this.diag(
          `output is not playing (audio device ${context.state}) — translated audio is being ` +
            "dropped until it resumes. Click this window if it has not been clicked since it " +
            "loaded, and check the audio device.",
          true,
        );
      }
      return;
    }
    this.outputStalled = false;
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
    this.speakingUntilMs = this.spoken.endsAtMs;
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
    this.clearSetupTimer();
    this.reconnectAttempt = 0;
    this.stalled = false;
    this.holdRequested = false;
    this.spareGrant = null;
    this.unpaidSlices = 0;
    this.paidUntil = null;
    this.captions.reset();
    this.source.reset();
    // Per-session totals: a reconnect keeps counting, ending the service does not.
    this.spoken = NO_SPOKEN_AUDIO;
    this.utterancesSpoken = 0;
    this.lastUtteranceAtMs = null;
    this.speakingUntilMs = null;
    // Ends the service's bleed evidence, and re-arms a watch that had disabled
    // itself — next Sunday starts from nothing observed, either way.
    this.sourceScripts = NO_SCRIPT_SWITCHES;
    const ws = this.ws;
    this.ws = null;
    this.setState({ kind: "idle" }); // before close() so onclose sees idle
    closeQuietly(ws);
    this.releaseEverything();
    this.closePlayback();
  }

  /// The operator's restart of this one feed: hang up and connect again now,
  /// without touching any other language (2026-11-22: Korean stopped
  /// while English carried on, and the only restart was End Session for both).
  ///
  /// It is a drop the operator asked for, so it does what handleDrop does —
  /// cancel any start in flight, close the socket, release what it held — and
  /// then starts at once, counted as a first reconnect. What a reconnect keeps,
  /// this keeps: the playback graph (phones stay on their track), the hold, the
  /// captions, the service's totals.
  ///
  /// Returns whether it restarted, so the console logs only what happened.
  restart(): boolean {
    if (!this.canRestart) return false;
    const kind = this._state.kind;
    // The new handshake gets its own clock. start() sets `connecting`, and
    // from `connecting` that is no change of state: left alone, a feed
    // restarted because it was stuck stayed restartable, and every further
    // press cancelled the handshake the last one began and, on included time,
    // could buy another slice (review, 2026-11-22: three presses, three).
    this.stateSinceMs = Date.now();
    this.clearSetupTimer();
    this.startEpoch += 1;
    this.dropSocket();
    this.releaseEverything();
    // A feed that was up is COMING BACK, and start() has to know it: at zero
    // it reads a microphone busy for this one moment as a first Go Live that
    // failed, and ends the feed for good where a routine drop would retry
    // (review, 2026-11-22). One, not zero — and not whatever the ladder had
    // climbed to. A failed feed keeps zero: its own retry (`stalled`) or its
    // permanent fault already decides what a failure means there.
    this.reconnectAttempt = kind === "failed" ? 0 : 1;
    void this.start();
    return true;
  }

  /// Whether a restart would do anything right now.
  ///
  /// Not for a feed already on its way up: restarting a handshake only makes
  /// it later, and on included time each new start can buy another slice —
  /// unless it has sat in that one state for RESTART_STUCK_MS. Opening the
  /// microphone and building the audio graph have no timeout of their own, and
  /// a feed hung there would otherwise sit in "connecting" with the one
  /// control meant for a stuck language greyed out. A feed working through the
  /// reconnect ladder changes state at every attempt, so its attempts are each
  /// timed on their own and one qualifies only if it has itself gone on that
  /// long: the ladder is already doing what a restart would.
  ///
  /// And not for a feed nobody is listening to, for the reason handleDrop does
  /// not reconnect one: it would open another billed session for no listener.
  get canRestart(): boolean {
    const kind = this._state.kind;
    if (kind === "idle" || this.unattended) return false;
    if (kind === "connecting" || kind === "reconnecting") {
      return Date.now() - this.stateSinceMs >= RESTART_STUCK_MS;
    }
    return true;
  }

  /// Everything a SOCKET held: capture, gate, contexts, pending input. The
  /// playback graph is not here on purpose — see `playContext`.
  private releaseEverything(): void {
    this.gate?.close();
    this.gate = null;
    this.extracted?.close();
    this.extracted = null;
    for (const track of this.rawStream?.getTracks() ?? []) track.stop();
    this.rawStream = null;
    void this.captureContext?.close().catch(() => {});
    this.captureContext = null;
    // Settle any join still waiting on the graph: it gets the graph if this
    // channel has one, and correctly yields no feed if the start failed before
    // building it — rather than hanging that phone forever.
    this.playbackReadyResolve?.();
    this.playbackReadyResolve = null;
    this.pending = [];
    this.pendingLength = 0;
    this.playHead = 0;
  }

  /// The end of the feed, as far as the phones are concerned.
  private closePlayback(): void {
    void this.playContext?.close().catch(() => {});
    this.playContext = null;
    this.playGain = null;
    this.listenerTap = null;
  }

  /// Hold is a request that outlives the socket (see `holdRequested`). It is
  /// applied at once when the feed is live, and remembered for the moment it
  /// next is — a feed mid-reconnect comes back held if the operator asked.
  toggleHold(): void {
    this.setHold(!this.holdRequested);
  }

  /// What was asked for, whatever the socket is doing right now.
  get holdWanted(): boolean {
    return this.holdRequested;
  }

  /// Hold as the state wanted, not a flip. The store used to decide whether to
  /// toggle from `state.kind === "holding"`, which a feed mid-reconnect never
  /// is: Hold then Resume during one feed's ten-minute reconnect left that
  /// language held — silent in the room — and a remote's repeated "hold"
  /// flipped it back off (found in review, 2026-11-11).
  ///
  /// Recorded on a FAILED feed too: one that is retrying comes back in the
  /// state asked for, rather than in whatever was asked before it failed.
  setHold(held: boolean): void {
    if (this._state.kind === "idle") return;
    this.holdRequested = held;
    if (this._state.kind === "live" && held) this.setState({ kind: "holding" });
    else if (this._state.kind === "holding" && !held) this.setState({ kind: "live" });
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    if (this.deps.router) this.deps.router.setVolume(this.volume);
    else if (this.playGain) this.playGain.gain.value = faderToGain(this.volume);
  }

  private diag(message: string, always = false): void {
    console.debug(`[gemini:${this.targetLanguage}] ${message}`);
    if (!always && this.diagBudget <= 0) return;
    if (!always) this.diagBudget -= 1;
    this.deps.onDiag?.(message);
  }

  private setState(state: TranslationState): void {
    if (state.kind !== this._state.kind) this.stateSinceMs = Date.now();
    this._state = state;
    this.notify();
  }

  private notify(): void {
    this.onChange?.();
  }
}

/// The handshake never completed: connection refused, DNS, or the open timed
/// out. Named so start()'s catch can tell a drop from a local failure.
class SocketNeverOpened extends Error {}
/// Setup is unfinished (no key, no included time left): retrying cannot help.
class SetupFault extends Error {}
/// Included time would be spent on a retry that has not worked several times.
class IncludedPaused extends Error {}
/// The operator can fix this without ending the session (sign in again).
class OperatorFault extends Error {}

/// How long an unpresented token is reused. Google opens a session with it
/// for 60 s after it is minted (OPEN_WINDOW_SECONDS in api/gemini-token.ts).
const GRANT_REUSE_MS = 45_000;
/// Slices a feed may buy without once going live before each further one
/// has to wait.
const FREE_UNPAID_SLICES = 3;
/// The wait before the next, doubling each time (30 s, 1 min, 2 min) up to the
/// maximum. A waiting feed is asked again on the 30 s stalled timer, so the
/// longest a language stays dark after the service answers again is the
/// maximum plus one tick: about three and a half minutes.
///
/// THE TRADE, stated: this is silence against spend, and it leans to silence
/// being worse. A feed that keeps failing AFTER our server has sold it a
/// token (Google down or refusing; a firewall that passes HTTPS and blocks
/// the socket) buys about two dozen slices an hour — four times what a live
/// feed uses, where main bought well over a hundred. A longer maximum spends
/// less and stays dark longer. A venue whose network is simply down buys
/// nothing: the token request fails too.
const UNPAID_GAP_BASE_MS = 30_000;
const UNPAID_GAP_MAX_MS = 3 * 60_000;

/// One session's worth of included time: a token for the Constrained
/// endpoint, how long it lasts, and what the organization has left after it.
/// Paid up front and never given back (see api/gemini-token.ts for why).
export interface IncludedGrant {
  token: string;
  seconds: number;
  remaining: number;
}

/// How long a feed has to have sat in `connecting` before Restart is offered
/// on it again. Longer than the timeouts a start does have, end to end — 15 s
/// for the included-time request (the store's), 15 s for the socket to open,
/// then SETUP_ACK_TIMEOUT_MS for the setup to be acknowledged: 40 s — so a
/// handshake those would have ended anyway is not cut short, and its token is
/// not thrown away for a second one. The steps with no timeout (the
/// microphone, the audio graph) come on top, which is the hang this exists
/// for; a start slowed by those AND by the network can still pass it.
export const RESTART_STUCK_MS = 45_000;

/// Below this, every new session says how much included time is left, so the
/// booth hears about it before a language stops rather than when it does.
const INCLUDED_WARN_SECONDS = 20 * 60;

/// Close a socket without hearing about it: its onclose is what turns a close
/// into a drop, and this is a close we chose.
function closeQuietly(ws: WebSocket | null): void {
  if (!ws) return;
  ws.onclose = null;
  try {
    ws.close();
  } catch {
    /* already closed */
  }
}
