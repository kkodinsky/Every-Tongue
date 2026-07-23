import {
  captureConstraints,
  primeAndEnumerate,
  probeChannelCount,
  resolveDevice,
  type AudioDeviceList,
} from "../channel/audioDevices";
import { CascadeChannel } from "../channel/cascadeChannel";
import { extractInputChannel, type ExtractedInput } from "../channel/channelExtract";
import { ClientSecretError, fetchClientSecret } from "../channel/clientSecretClient";
import { TranslationChannel } from "../channel/translationChannel";
import { makeWebRTCCoreFactory } from "../channel/webrtcCore";
import type { CaptionBuffer } from "../lib/captionBuffer";
import { Settings } from "../lib/settings";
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
  targetLanguage: string;
  onChange: (() => void) | null;
  start(): void;
  stop(): void;
  toggleHold(): void;
  setVolume(volume: number): void;
}

export interface StoreDeps {
  settings: Settings;
  audioElement: HTMLAudioElement | null;
  now?: () => number;
  /// Injected so the store can be tested without a real WebRTC channel; the
  /// default builds the production TranslationChannel.
  createChannel?: (targetLanguage: string, onChange: () => void) => ChannelHandle;
}

/// App-level state that outlives any single screen. Crucially the channel and
/// the <audio> sink live here, not in a screen, so navigating between Live /
/// Settings / Diagnostics during a service never tears down translation.
export class AppStore {
  readonly settings: Settings;
  readonly errorLog = new ErrorLog();
  channel: ChannelHandle | null = null;
  devices: AudioDeviceList | null = null;
  deviceError: string | null = null;
  /// Channels the selected input device exposes; drives the channel picker.
  inputChannelCount = 1;
  /// ElevenLabs voices for the cascade engine's voice picker.
  voices: { id: string; name: string }[] = [];
  screen: ScreenId;
  volume = 1;
  tokenRejected = false;
  liveSinceMs: number | null = null;
  /// The current input MediaStream (preview while idle, live capture while
  /// running) so a screen's VU meter can attach without owning capture.
  inputStream: MediaStream | null = null;

  private readonly audioElement: HTMLAudioElement | null;
  private readonly now: () => number;
  private readonly createChannel: (targetLanguage: string, onChange: () => void) => ChannelHandle;
  private readonly subscribers = new Set<() => void>();
  private lastLoggedStateKind: string | null = null;
  private lastLoggedError: string | null = null;
  /// Preview capture (idle) kept separate from the live channel's capture so
  /// the raw device stream can be stopped even when the meter shows an
  /// isolated channel.
  private previewRaw: MediaStream | null = null;
  private previewExtract: ExtractedInput | null = null;

  constructor(deps: StoreDeps) {
    this.settings = deps.settings;
    this.audioElement = deps.audioElement;
    this.now = deps.now ?? (() => Date.now());
    this.volume = deps.settings.defaultVolume;
    this.screen = initialScreen(this.settings.token !== null);
    this.createChannel =
      deps.createChannel ??
      ((targetLanguage, onChange) => {
        if (this.settings.engine === "cascade") {
          const channel = new CascadeChannel({
            targetLanguage,
            token: this.settings.token ?? "",
            voiceId: this.settings.voiceId,
            inputDeviceId: resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []).deviceId,
            inputChannel: this.settings.inputChannel,
            inputChannelCount: this.inputChannelCount,
            outputDeviceId: resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? [])
              .deviceId,
            audioElement: this.audioElement!,
            onLocalStream: (stream) => {
              this.inputStream = stream;
              this.emit();
            },
          });
          channel.onChange = onChange;
          return channel;
        }
        const channel = new TranslationChannel({
          fetchSecret: (target) => this.fetchSecret(target),
          createCore: makeWebRTCCoreFactory({
            inputDeviceId: resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? [])
              .deviceId,
            inputChannel: this.settings.inputChannel,
            inputChannelCount: this.inputChannelCount,
            outputDeviceId: resolveDevice(this.settings.outputDeviceId, this.devices?.outputs ?? [])
              .deviceId,
            audioElement: this.audioElement!,
            onLocalStream: (stream) => {
              this.inputStream = stream;
              this.emit();
            },
          }),
        });
        channel.targetLanguage = targetLanguage;
        channel.onChange = onChange;
        return channel;
      });
  }

  subscribe(fn: () => void): void {
    this.subscribers.add(fn);
  }

  emit(): void {
    for (const fn of this.subscribers) fn();
  }

  navigate(screen: ScreenId): void {
    this.screen = resolveScreen(screen, this.settings.token !== null);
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
      await this.refreshChannelCount();
      void this.startPreview();
    }
  }

  /// Called from Settings when the operator picks a different input device.
  /// The channel choice resets (channels are device-specific) and the count
  /// is re-probed so the picker reflects the new device.
  async setInputDevice(deviceId: string | null): Promise<void> {
    this.settings.inputDeviceId = deviceId;
    this.settings.inputChannel = null;
    await this.refreshChannelCount();
    await this.startPreview();
    this.emit();
  }

  setInputChannel(index: number | null): void {
    this.settings.inputChannel = index;
    void this.startPreview();
    this.emit();
  }

  private async refreshChannelCount(): Promise<void> {
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    this.inputChannelCount = await probeChannelCount(input.deviceId);
  }

  /// Loads the ElevenLabs voice list for the cascade engine's voice picker.
  async loadVoices(): Promise<void> {
    if (!this.settings.token) return;
    try {
      const res = await fetch("/api/voices", {
        headers: { Authorization: `Bearer ${this.settings.token}` },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { voices?: { id: string; name: string }[] };
      this.voices = body.voices ?? [];
      this.emit();
    } catch {
      /* voice list is best-effort; cascade falls back to the server default */
    }
  }

  async startPreview(): Promise<void> {
    if (this.channel) return; // live capture owns the device
    this.stopPreview();
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    try {
      const raw = await navigator.mediaDevices.getUserMedia(
        captureConstraints(input.deviceId, this.inputChannelCount),
      );
      this.previewRaw = raw;
      this.previewExtract = extractInputChannel(raw, this.settings.inputChannel);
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
    if (!this.settings.token || this.channel) return;
    this.stopPreview();
    this.tokenRejected = false;
    this.lastLoggedStateKind = null;
    this.lastLoggedError = null;

    const channel = this.createChannel(this.settings.targetLanguage, () => this.onChannelChange());
    channel.setVolume(this.volume);
    this.channel = channel;
    this.liveSinceMs = this.now();
    channel.start();
    this.emit();
  }

  stopLive(): void {
    // Instantaneous by design: silence the sink synchronously so the operator
    // never hears translated audio play on after Stop, independent of the
    // WebRTC peer.close() that channel.stop() kicks off.
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.srcObject = null;
    }
    this.channel?.stop();
    this.channel = null;
    this.liveSinceMs = null;
    this.inputStream = null;
    this.emit();
    void this.startPreview();
  }

  toggleHold(): void {
    this.channel?.toggleHold();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(volume, 1));
    this.settings.defaultVolume = this.volume;
    this.channel?.setVolume(this.volume);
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
    this.emit();
  }

  private describeState(state: TranslationState): string {
    return state.kind === "reconnecting" ? `reconnecting (attempt ${state.attempt})` : state.kind;
  }

  private async fetchSecret(targetLanguage: string) {
    try {
      return await fetchClientSecret({ token: this.settings.token ?? "", targetLanguage });
    } catch (error) {
      if (error instanceof ClientSecretError && error.status === 401) {
        this.tokenRejected = true;
      }
      throw error;
    }
  }
}
