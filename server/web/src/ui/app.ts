import { ClientSecretError, fetchClientSecret } from "../channel/clientSecretClient";
import {
  captureConstraints,
  primeAndEnumerate,
  resolveDevice,
  type AudioDeviceList,
} from "../channel/audioDevices";
import { TranslationChannel } from "../channel/translationChannel";
import { makeWebRTCCoreFactory } from "../channel/webrtcCore";
import { OUTPUT_LANGUAGES, outputName } from "../lib/languages";
import { Settings } from "../lib/settings";
import type { TranslationState } from "../lib/stateMachine";
import { VuMeter } from "./vuMeter";

/// The operator console: one screen, three faces (setup / ready / live).
/// Hand-rolled render-on-change — at this size a framework buys nothing.
export function mountApp(root: HTMLElement): void {
  new App(root).init();
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

class App {
  private readonly settings = new Settings(localStorage);
  private readonly meter = new VuMeter();
  private devices: AudioDeviceList | null = null;
  private deviceError: string | null = null;
  private channel: TranslationChannel | null = null;
  private previewStream: MediaStream | null = null;
  private liveSinceMs: number | null = null;
  private tokenRejected = false;
  private wakeLock: WakeLockSentinel | null = null;
  private volume = 1.0;

  constructor(private readonly root: HTMLElement) {}

  init(): void {
    this.render();
    if (this.settings.token) void this.loadDevices();

    setInterval(() => {
      if (this.channel?.isActive) this.render();
    }, 1_000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.channel?.isActive) {
        void this.acquireWakeLock();
      }
    });

    window.addEventListener("beforeunload", (event) => {
      if (this.channel?.isActive) event.preventDefault();
    });
  }

  // MARK: - Actions

  private async loadDevices(): Promise<void> {
    this.deviceError = null;
    try {
      this.devices = await primeAndEnumerate();
    } catch {
      this.devices = null;
      this.deviceError =
        "Microphone access is required to list audio devices. Allow it in the browser prompt (or the address-bar mic icon) and retry.";
    }
    this.render();
    if (this.devices) this.startPreviewMeter();
  }

  private startPreviewMeter(): void {
    this.stopPreviewMeter();
    const input = resolveDevice(this.settings.inputDeviceId, this.devices?.inputs ?? []);
    void navigator.mediaDevices
      .getUserMedia(captureConstraints(input.deviceId))
      .then((stream) => {
        this.previewStream = stream;
        this.meter.attach(stream);
      })
      .catch(() => {});
  }

  private stopPreviewMeter(): void {
    this.meter.detach();
    for (const track of this.previewStream?.getTracks() ?? []) track.stop();
    this.previewStream = null;
  }

  private goLive(): void {
    const token = this.settings.token;
    if (!token || !this.devices) return;
    const input = resolveDevice(this.settings.inputDeviceId, this.devices.inputs);
    const output = resolveDevice(this.settings.outputDeviceId, this.devices.outputs);

    // The live core owns capture from here; the preview stream must let go
    // of the device first (some interfaces are single-client).
    this.stopPreviewMeter();
    this.tokenRejected = false;

    const audioElement = document.getElementById("translated-audio") as HTMLAudioElement;
    const channel = new TranslationChannel({
      fetchSecret: async (targetLanguage) => {
        try {
          return await fetchClientSecret({ token, targetLanguage });
        } catch (error) {
          if (error instanceof ClientSecretError && error.status === 401) {
            this.tokenRejected = true;
          }
          throw error;
        }
      },
      createCore: makeWebRTCCoreFactory({
        inputDeviceId: input.deviceId,
        outputDeviceId: output.deviceId,
        audioElement,
        onLocalStream: (stream) => this.meter.attach(stream),
      }),
    });
    channel.targetLanguage = this.settings.targetLanguage;
    channel.onChange = () => this.render();
    channel.setVolume(this.volume);
    this.channel = channel;
    this.liveSinceMs = Date.now();
    channel.start();
    void this.acquireWakeLock();
    this.render();
  }

  private stopLive(): void {
    this.channel?.stop();
    this.channel = null;
    this.liveSinceMs = null;
    void this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
    this.render();
    this.startPreviewMeter();
  }

  private async acquireWakeLock(): Promise<void> {
    if (!("wakeLock" in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      // Denied (battery saver etc.) — the operator just has to keep the
      // machine awake themselves; translation itself is unaffected.
    }
  }

  // MARK: - Render

  private render(): void {
    const channel = this.channel;
    const active = channel?.isActive ?? false;
    this.root.innerHTML = `
      <header class="console">
        <h1>Church Live Translate</h1>
        ${this.statusPill()}
      </header>
      ${this.browserBanner()}
      ${active ? this.liveView(channel!) : this.idleView()}
      <p class="footer-note">Runs in Chrome or Edge · audio is never recorded or stored</p>
    `;
    this.wire();
  }

  private statusPill(): string {
    const channel = this.channel;
    if (!channel || channel.state.kind === "idle") {
      return `<span class="pill"><span class="dot"></span>Ready</span>`;
    }
    const rotating = channel.isRotating ? " · refreshing" : "";
    switch (channel.state.kind) {
      case "fetchingSecret":
      case "connecting":
        return `<span class="pill warn"><span class="dot"></span>Connecting…</span>`;
      case "live":
        return `<span class="pill live"><span class="dot"></span>Live${rotating}</span>`;
      case "holding":
        return `<span class="pill warn"><span class="dot"></span>On hold${rotating}</span>`;
      case "reconnecting":
        return `<span class="pill warn"><span class="dot"></span>Reconnecting (attempt ${channel.state.attempt})…</span>`;
      case "failed":
        return `<span class="pill danger"><span class="dot"></span>Stopped</span>`;
      default:
        return `<span class="pill"><span class="dot"></span>Ready</span>`;
    }
  }

  private browserBanner(): string {
    if ("setSinkId" in HTMLMediaElement.prototype) return "";
    return `<div class="banner warn">This browser can't choose an audio output device. Use Chrome or Edge so translated audio can be sent to the headset transmitter.</div>`;
  }

  private idleView(): string {
    if (!this.settings.token) return this.tokenSetup();

    const failed = this.channel?.state.kind === "failed" ? this.channel.state : null;
    const failureBanner = failed
      ? `<div class="banner danger">${escapeHtml(failed.message)}${
          this.tokenRejected ? " — the operator token was rejected; re-enter it below." : ""
        }</div>`
      : "";
    const tokenHint = this.tokenRejected ? this.tokenSetup() : "";

    if (this.deviceError) {
      return `${failureBanner}<div class="card">
        <div class="banner danger">${escapeHtml(this.deviceError)}</div>
        <button id="retry-devices">Retry device access</button>
      </div>${tokenHint}`;
    }
    if (!this.devices) {
      return `${failureBanner}<div class="card"><p>Requesting audio device access…</p></div>${tokenHint}`;
    }

    const input = resolveDevice(this.settings.inputDeviceId, this.devices.inputs);
    const output = resolveDevice(this.settings.outputDeviceId, this.devices.outputs);
    const missingWarning =
      input.missing || output.missing
        ? `<div class="banner warn">A previously chosen ${
            input.missing ? "input" : "output"
          } device isn't connected. Check the USB interface, then Refresh.</div>`
        : "";

    return `${failureBanner}
      <div class="card">
        <h2>Audio</h2>
        ${missingWarning}
        <div class="field">
          <label for="input-device">Input — from the soundboard</label>
          ${this.deviceSelect("input-device", this.devices.inputs, input.deviceId)}
        </div>
        <div class="field">
          <label for="output-device">Output — to the headset transmitter</label>
          ${this.deviceSelect("output-device", this.devices.outputs, output.deviceId)}
        </div>
        <div class="field">
          <label>Input level</label>
          <canvas id="vu-canvas" class="vu" width="600" height="14"></canvas>
        </div>
        <button id="refresh-devices" class="subtle">↻ Refresh devices</button>
      </div>
      <div class="card">
        <h2>Translation</h2>
        <div class="field">
          <label for="target-language">Listeners hear</label>
          <select id="target-language">
            ${OUTPUT_LANGUAGES.map(
              (l) =>
                `<option value="${l.code}"${l.code === this.settings.targetLanguage ? " selected" : ""}>${l.name}</option>`,
            ).join("")}
          </select>
          <label style="margin-top:6px">Speaker's language is detected automatically.</label>
        </div>
      </div>
      <button id="go-live" class="primary">Go Live</button>
      <div style="text-align:center;margin-top:10px"><button id="change-token" class="subtle">Change operator token</button></div>
      ${tokenHint}`;
  }

  private tokenSetup(): string {
    return `<div class="card">
      <h2>Operator token</h2>
      <p style="color:var(--muted);font-size:14px">One-time setup: paste the operator token for this computer. It stays in this browser only.</p>
      <div class="field"><input id="token-input" type="password" autocomplete="off" placeholder="Operator token" /></div>
      <button id="save-token" class="primary">Save token</button>
    </div>`;
  }

  private liveView(channel: TranslationChannel): string {
    const elapsed = this.liveSinceMs ? Date.now() - this.liveSinceMs : 0;
    const captions = channel.captions.lines
      .map((l) => `<div class="${l.isFinal ? "final" : "open"}">${escapeHtml(l.text)}</div>`)
      .join("");
    const holding = channel.state.kind === "holding";
    const gap = channel.captionGapS;
    const age = channel.sessionAgeS;

    return `
      <div class="card">
        <div class="elapsed">${formatElapsed(elapsed)}</div>
        <div class="sub">Translating to ${outputName(channel.targetLanguage)}</div>
        <div class="field">
          <label>Input level</label>
          <canvas id="vu-canvas" class="vu" width="600" height="14"></canvas>
        </div>
        <div class="field">
          <label for="volume">Output volume</label>
          <input id="volume" type="range" min="0" max="1" step="0.05" value="${this.volume}" />
        </div>
        <div class="row">
          <button id="hold">${holding ? "Resume" : "Hold"}</button>
          <button id="stop" class="danger">Stop</button>
        </div>
      </div>
      <div class="card">
        <h2>Captions</h2>
        <div class="captions">${captions || `<div class="open">Waiting for speech…</div>`}</div>
      </div>
      <div class="card">
        <details class="diag">
          <summary>Diagnostics</summary>
          <table>
            <tr><td>Connection</td><td>${channel.state.kind}${channel.isRotating ? " (rotating)" : ""}</td></tr>
            <tr><td>Caption gap</td><td>${gap === null ? "—" : `${gap.toFixed(2)} s`}</td></tr>
            <tr><td>Session age</td><td>${age === null ? "—" : formatElapsed(age * 1000)}</td></tr>
            <tr><td>Last error</td><td>${channel.lastError ? escapeHtml(channel.lastError) : "—"}</td></tr>
          </table>
        </details>
      </div>`;
  }

  private deviceSelect(
    id: string,
    devices: { deviceId: string; label: string }[],
    selected: string | null,
  ): string {
    const options = [
      `<option value=""${selected === null ? " selected" : ""}>System default</option>`,
      ...devices.map(
        (d) =>
          `<option value="${escapeHtml(d.deviceId)}"${d.deviceId === selected ? " selected" : ""}>${escapeHtml(d.label)}</option>`,
      ),
    ];
    return `<select id="${id}">${options.join("")}</select>`;
  }

  // MARK: - Event wiring (rebuilt after every render)

  private wire(): void {
    const on = (id: string, event: string, handler: (e: Event) => void) =>
      document.getElementById(id)?.addEventListener(event, handler);

    on("save-token", "click", () => {
      const input = document.getElementById("token-input") as HTMLInputElement | null;
      const value = input?.value.trim();
      if (!value) return;
      this.settings.token = value;
      this.tokenRejected = false;
      this.render();
      void this.loadDevices();
    });
    on("change-token", "click", () => {
      this.settings.token = null;
      this.render();
    });
    on("retry-devices", "click", () => void this.loadDevices());
    on("refresh-devices", "click", () => void this.loadDevices());
    on("input-device", "change", (e) => {
      this.settings.inputDeviceId = (e.target as HTMLSelectElement).value || null;
      this.startPreviewMeter();
    });
    on("output-device", "change", (e) => {
      this.settings.outputDeviceId = (e.target as HTMLSelectElement).value || null;
    });
    on("target-language", "change", (e) => {
      this.settings.targetLanguage = (e.target as HTMLSelectElement).value;
    });
    on("go-live", "click", () => this.goLive());
    on("hold", "click", () => this.channel?.toggleHold());
    on("stop", "click", () => this.stopLive());
    on("volume", "input", (e) => {
      this.volume = Number((e.target as HTMLInputElement).value);
      this.channel?.setVolume(this.volume);
    });
  }
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}
