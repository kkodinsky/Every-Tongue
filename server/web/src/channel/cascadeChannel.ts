import { CaptionBuffer } from "../lib/captionBuffer";
import type { TranslationState } from "../lib/stateMachine";
import type { ChannelHandle } from "../ui/store";
import { captureConstraints } from "./audioDevices";
import { extractInputChannel, type ExtractedInput } from "./channelExtract";
import { Segmenter } from "./segmenter";

/// The "OpenAI + ElevenLabs" engine, browser side. Captures the mic, segments
/// it into phrases (Segmenter), posts each phrase to /api/cascade, and plays
/// the returned fixed-voice audio in order. Implements the same ChannelHandle
/// the store/UI already speak, so switching engines is transparent. Chunked,
/// not streaming — each phrase lands a couple seconds after it's spoken.
export interface CascadeDeps {
  targetLanguage: string;
  token: string;
  voiceId: string | null;
  inputDeviceId: string | null;
  inputChannel: number | null;
  inputChannelCount: number;
  outputDeviceId: string | null;
  audioElement: HTMLAudioElement;
  cascadeUrl?: string;
  onLocalStream?: (stream: MediaStream) => void;
}

function base64ToBlob(base64: string, type: string): Blob {
  const bytes = atob(base64);
  const buf = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i);
  return new Blob([buf], { type });
}

export class CascadeChannel implements ChannelHandle {
  captions = new CaptionBuffer();
  captionGapS: number | null = null;
  lastError: string | null = null;
  readonly isRotating = false;
  targetLanguage: string;
  onChange: (() => void) | null = null;

  private _state: TranslationState = { kind: "idle" };
  private startedAtMs = 0;
  private volume = 1;
  private rawStream: MediaStream | null = null;
  private extracted: ExtractedInput | null = null;
  private segmenter: Segmenter | null = null;
  private readonly playQueue: string[] = [];
  private playing = false;
  private currentUrl: string | null = null;

  constructor(private readonly deps: CascadeDeps) {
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
    this.setState({ kind: "connecting" });
    this.lastError = null;
    this.captions.reset();
    try {
      const raw = await navigator.mediaDevices.getUserMedia(
        captureConstraints(this.deps.inputDeviceId, this.deps.inputChannelCount),
      );
      this.rawStream = raw;
      this.extracted = extractInputChannel(raw, this.deps.inputChannel);
      this.deps.onLocalStream?.(this.extracted.stream);

      const el = this.deps.audioElement;
      if (this.deps.outputDeviceId && "setSinkId" in el) {
        void el.setSinkId(this.deps.outputDeviceId).catch(() => {});
      }

      this.segmenter = new Segmenter({ onSegment: (b) => this.handleSegment(b) });
      this.segmenter.start(this.extracted.stream);

      this.startedAtMs = Date.now();
      this.setState({ kind: "live" });
    } catch {
      this.lastError = "Microphone access failed";
      this.setState({ kind: "failed", message: this.lastError });
    }
  }

  stop(): void {
    this.segmenter?.stop();
    this.segmenter = null;
    this.extracted?.close();
    this.extracted = null;
    for (const t of this.rawStream?.getTracks() ?? []) t.stop();
    this.rawStream = null;
    this.playQueue.length = 0;
    this.playing = false;
    const el = this.deps.audioElement;
    el.pause();
    el.removeAttribute("src");
    el.load();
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
    this.deps.audioElement.volume = this.volume;
  }

  private handleSegment(blob: Blob): void {
    // Drop phrases while held or not live.
    if (this._state.kind !== "live") {
      console.debug("[cascade] segment dropped, state=", this._state.kind);
      return;
    }
    console.debug("[cascade] segment", blob.size, "bytes, posting…");
    const t0 = Date.now();
    const form = new FormData();
    form.append("audio", blob, "chunk.webm");
    form.append("targetLanguage", this.targetLanguage);
    if (this.deps.voiceId) form.append("voiceId", this.deps.voiceId);

    fetch(this.deps.cascadeUrl ?? "/api/cascade", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.deps.token}` },
      body: form,
    })
      .then(async (res) => {
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          console.warn("[cascade] POST failed", res.status, detail);
          this.lastError = `Cascade error (${res.status})`;
          this.notify();
          return;
        }
        const body = (await res.json()) as {
          sourceText?: string;
          translatedText?: string;
          audioBase64?: string | null;
        };
        console.debug("[cascade] result src=", body.sourceText, "→", body.translatedText, "audio=", !!body.audioBase64);
        if (body.translatedText) this.captions.applyDelta(`${body.translatedText} `);
        this.captionGapS = (Date.now() - t0) / 1000;
        if (body.audioBase64) this.enqueue(body.audioBase64);
        this.notify();
      })
      .catch((e) => {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.notify();
      });
  }

  private enqueue(base64: string): void {
    this.playQueue.push(base64);
    this.playNext();
  }

  private playNext(): void {
    if (this.playing) return;
    const next = this.playQueue.shift();
    if (!next) return;
    this.playing = true;
    const url = URL.createObjectURL(base64ToBlob(next, "audio/mpeg"));
    this.currentUrl = url;
    const el = this.deps.audioElement;
    el.src = url;
    el.volume = this.volume;
    el.onended = () => {
      URL.revokeObjectURL(url);
      if (this.currentUrl === url) this.currentUrl = null;
      this.playing = false;
      this.playNext();
    };
    void el.play().catch(() => {
      this.playing = false;
    });
  }

  private setState(state: TranslationState): void {
    this._state = state;
    this.notify();
  }

  private notify(): void {
    this.onChange?.();
  }
}
