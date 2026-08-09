import { CaptionBuffer } from "../lib/captionBuffer";
import type { RealtimeEvent } from "../lib/realtimeEvent";
import { defaultRotationPolicy, shouldRotate, type RotationPolicy } from "../lib/rotationPolicy";
import {
  backoffDelayS,
  MAX_ATTEMPTS,
  TranslationStateMachine,
  type TranslationEvent,
  type TranslationState,
} from "../lib/stateMachine";
import { TranslationLatency } from "../lib/translationLatency";
import type { ClientSecret } from "./clientSecretClient";
import type { Core, CoreFactory } from "./core";

/// One translation channel: one OpenAI session, one target language, one
/// output sink. Port of TranslationSession.swift. Multi-language later means
/// N instances of this class — it owns no UI and takes everything as input.
///
/// Swift's Task cancellation becomes a runId generation counter here: every
/// cancel point bumps `runId`, and async continuations compare their captured
/// id before touching state.
export interface ChannelDeps {
  fetchSecret: (targetLanguage: string) => Promise<ClientSecret>;
  createCore: CoreFactory;
  /// The store's persistent remote-stream tap for listeners' phones (a getter:
  /// the tap is created per Go Live, after this channel's deps are baked).
  /// Store-owned because it must outlive every rotation this channel performs.
  listenerFeed?: () => MediaStream | null;
}

export class TranslationChannel {
  captions = new CaptionBuffer();
  /// Measured source-caption → translated-caption gap. Intentionally excludes
  /// local playout buffering (it's data-channel timestamps only).
  captionGapS: number | null = null;
  lastError: string | null = null;
  /// True during a graceful session rotation (the brief make-fresh swap near
  /// the 60-min cap). The UI can show a subtle hint; state stays live.
  isRotating = false;
  targetLanguage = "en";
  /// UI subscription: called after every observable change.
  onChange: (() => void) | null = null;

  private machine = new TranslationStateMachine();
  private latency = new TranslationLatency();
  private core: Core | null = null;
  private runId = 0;
  private rotationTimeout: ReturnType<typeof setTimeout> | null = null;
  private rotationInterval: ReturnType<typeof setInterval> | null = null;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  /// When the current OpenAI session became live — reset on every (re)connect
  /// and rotation, so the rotation clock tracks the actual session.
  private sessionStartedAtMs = 0;
  /// Last time a transcript delta arrived; drives quiet-gap detection.
  private lastActivityAtMs = 0;
  /// True from the moment handleDrop schedules a delayed reconnect until that
  /// attempt actually starts running in openConnection(). Guards against
  /// WebRTC's cascading disconnected → failed → closed emissions re-entering
  /// handleDrop and stacking duplicate reconnects for one real drop.
  private hasPendingReconnect = false;
  private volume = 1.0;

  constructor(
    private readonly deps: ChannelDeps,
    private readonly rotationPolicy: RotationPolicy = defaultRotationPolicy,
  ) {}

  get state(): TranslationState {
    return this.machine.state;
  }

  get isActive(): boolean {
    return this.state.kind !== "idle" && this.state.kind !== "failed";
  }

  get sessionAgeS(): number | null {
    return this.isActive && this.sessionStartedAtMs > 0
      ? (Date.now() - this.sessionStartedAtMs) / 1000
      : null;
  }

  start(): void {
    if (!this.apply({ kind: "startRequested" })) return;
    this.lastError = null;
    this.captions.reset();
    this.latency.reset();
    this.captionGapS = null;
    this.isRotating = false;
    this.clearRotationTimers();
    this.clearReconnectTimer();
    this.hasPendingReconnect = false;
    this.runId += 1;
    void this.openConnection(undefined, this.runId);
    this.notify();
  }

  stop(): void {
    this.runId += 1;
    this.clearRotationTimers();
    this.clearReconnectTimer();
    this.hasPendingReconnect = false;
    this.isRotating = false;
    this.tearDownCore();
    this.apply({ kind: "stopRequested" });
    this.notify();
  }

  toggleHold(): void {
    if (!this.apply({ kind: "holdToggled" })) return;
    this.core?.setSending(this.state.kind === "live");
    this.notify();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    this.core?.setVolume(this.volume);
  }

  /// A stream carrying what this feed plays, for listeners' phones.
  async listenerStream(): Promise<MediaStream | null> {
    return this.deps.listenerFeed?.() ?? null;
  }

  // MARK: - Connection lifecycle

  /// `preFetched` lets a rotation reuse a secret obtained while the previous
  /// session was still playing, so only the connect (not the token fetch)
  /// falls inside the audible gap.
  private async openConnection(preFetched: ClientSecret | undefined, runId: number): Promise<void> {
    // A retry that was merely scheduled is now actually starting — clear the
    // dedupe flag so a genuine failure of *this* attempt can go on to
    // schedule the next one.
    this.hasPendingReconnect = false;
    try {
      let secret: ClientSecret;
      if (preFetched && preFetched.expiresAtMs > Date.now() + 30_000) {
        secret = preFetched;
      } else {
        secret = await this.deps.fetchSecret(this.targetLanguage);
      }
      if (runId !== this.runId) return;
      // Invalid (and ignored) while reconnecting or rotating — connected
      // moves us back to live; from live/holding this is a no-op.
      this.apply({ kind: "secretReceived" });
      this.notify();

      const core = this.deps.createCore({
        onConnected: () => this.handleConnected(core),
        onDropped: (reason) => {
          if (this.core === core) this.handleDrop(reason);
        },
        onEvent: (event) => {
          if (this.core === core) this.handleEvent(event);
        },
      });
      this.core = core;
      await core.connect(secret.value);
      // stop() may have superseded us while connect was in flight. Tear the
      // now-orphaned core back down rather than leaving a live peer
      // connection (capture + billing) running past stop().
      if (runId !== this.runId) {
        core.shutDown();
        if (this.core === core) this.core = null;
        return;
      }
    } catch (error) {
      if (runId !== this.runId) return;
      this.handleDrop(error instanceof Error ? error.message : String(error));
    }
  }

  private handleConnected(core: Core): void {
    if (this.core !== core) return;
    // For an initial/reconnect this moves us to live; during a rotation the
    // state is already live/holding and this no-ops. Either way the session
    // is now serving audio, so (re)arm rotation and restore hold + volume
    // onto the fresh core.
    this.apply({ kind: "connected" });
    if (this.state.kind === "holding") core.setSending(false);
    core.setVolume(this.volume);
    this.sessionStartedAtMs = Date.now();
    this.lastActivityAtMs = Date.now();
    this.isRotating = false;
    this.scheduleRotationWatch();
    this.notify();
  }

  private handleEvent(event: RealtimeEvent): void {
    switch (event.kind) {
      case "outputTranscriptDelta":
        this.captions.applyDelta(event.delta);
        this.latency.recordOutputTranscript(Date.now());
        this.captionGapS = this.latency.captionGapS;
        this.lastActivityAtMs = Date.now();
        break;
      case "inputTranscriptDelta":
        this.latency.recordInputTranscript(Date.now());
        this.lastActivityAtMs = Date.now();
        break;
      case "serverError":
        this.lastError = event.message;
        break;
      case "ignored":
        return;
    }
    this.notify();
  }

  // MARK: - Session rotation (beat OpenAI's ~60-min session cap)

  /// After a fresh session goes live, watch its age; once past the soft
  /// limit, rotate on the first quiet gap (or at the hard limit).
  private scheduleRotationWatch(): void {
    this.clearRotationTimers();
    const check = () => {
      if (this.state.kind !== "live" && this.state.kind !== "holding") {
        this.clearRotationTimers();
        return;
      }
      const ageS = (Date.now() - this.sessionStartedAtMs) / 1000;
      const idleS = (Date.now() - this.lastActivityAtMs) / 1000;
      if (shouldRotate(this.rotationPolicy, ageS, idleS)) {
        this.clearRotationTimers();
        this.beginRotation();
      }
    };
    this.rotationTimeout = setTimeout(() => {
      check();
      if (this.rotationTimeout !== null) {
        this.rotationInterval = setInterval(check, 1_000);
      }
    }, this.rotationPolicy.softLimitS * 1_000);
  }

  /// Fetch the next secret while the current session is still playing, then
  /// tear down and reconnect. Break-before-make, triggered during a quiet gap
  /// so the swap lands in silence (kept from iOS for v1; make-before-break
  /// across two audio elements is a possible later refinement). A failed
  /// rotation degrades into the normal reconnect path.
  private beginRotation(): void {
    if ((this.state.kind !== "live" && this.state.kind !== "holding") || this.isRotating) return;
    this.isRotating = true;
    this.clearRotationTimers();
    this.hasPendingReconnect = false;
    this.runId += 1;
    const runId = this.runId;
    this.notify();
    void (async () => {
      const secret = await this.deps.fetchSecret(this.targetLanguage).catch(() => undefined);
      if (runId !== this.runId || !this.isActive) return;
      this.tearDownCore();
      await this.openConnection(secret, runId);
    })();
  }

  private handleDrop(reason: string): void {
    if (!this.isActive) return;
    // One real connection loss arrives as a cascade (disconnected → failed →
    // closed). Once a reconnect is scheduled for this drop, ignore further
    // re-entries until that attempt actually starts (openConnection clears
    // the flag). Deliberately not a `core !== null` check: that would also
    // suppress the legitimate reconnect-after-secret-fetch-failure path,
    // where core is null.
    if (this.hasPendingReconnect) return;

    // A drop supersedes any in-flight rotation: the graceful swap is moot
    // now, and the reconnect below re-arms the watch on success.
    this.isRotating = false;
    this.clearRotationTimers();

    // Supersede (don't just overwrite) anything still in flight — a pending
    // retry timer or an in-flight connect — so it can never fire after this
    // replacement is scheduled.
    this.runId += 1;
    this.clearReconnectTimer();
    this.tearDownCore();

    const nextAttempt = this.state.kind === "reconnecting" ? this.state.attempt + 1 : 1;
    const delayS = backoffDelayS(nextAttempt);
    if (delayS === null) {
      this.lastError = reason;
      this.apply({ kind: "gaveUp", message: `Connection lost — gave up after ${MAX_ATTEMPTS} attempts` });
      this.notify();
      return;
    }

    if (nextAttempt === 1) {
      this.apply({ kind: "connectionLost" });
    } else {
      this.apply({ kind: "retryScheduled", attempt: nextAttempt });
    }

    this.hasPendingReconnect = true;
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      void this.openConnection(undefined, this.runId);
    }, delayS * 1_000);
    this.notify();
  }

  private tearDownCore(): void {
    this.core?.shutDown();
    this.core = null;
  }

  private clearRotationTimers(): void {
    if (this.rotationTimeout !== null) clearTimeout(this.rotationTimeout);
    if (this.rotationInterval !== null) clearInterval(this.rotationInterval);
    this.rotationTimeout = null;
    this.rotationInterval = null;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimeout !== null) clearTimeout(this.reconnectTimeout);
    this.reconnectTimeout = null;
  }

  private apply(event: TranslationEvent): boolean {
    return this.machine.apply(event) !== null;
  }

  private notify(): void {
    this.onChange?.();
  }
}
