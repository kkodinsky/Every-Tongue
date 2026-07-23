/// Splits a live mic stream into phrase-sized audio blobs using simple energy
/// VAD: it records while there's speech and flushes a segment when a pause
/// lands (or a max length is hit). Each phrase gets its own MediaRecorder so
/// there's no shared-buffer race across restarts.
export interface SegmenterOptions {
  onSegment: (blob: Blob) => void;
  /// Pause (ms of quiet) that ends a phrase.
  silenceMs?: number;
  /// Ignore phrases shorter than this (coughs, clicks).
  minSpeechMs?: number;
  /// Force-flush a phrase this long even without a pause.
  maxPhraseMs?: number;
  /// RMS threshold (0..1) above which audio counts as speech.
  threshold?: number;
}

function pickMimeType(): string | undefined {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return candidates.find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t));
}

export class Segmenter {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private recorder: MediaRecorder | null = null;
  private raf = 0;
  private stream: MediaStream | null = null;
  private readonly mime = pickMimeType();

  private speaking = false;
  private silenceStartMs = 0;
  private speechStartMs = 0;
  private recStartMs = 0;

  private readonly silenceMs: number;
  private readonly minSpeechMs: number;
  private readonly maxPhraseMs: number;
  private readonly threshold: number;

  constructor(private readonly opts: SegmenterOptions) {
    this.silenceMs = opts.silenceMs ?? 700;
    this.minSpeechMs = opts.minSpeechMs ?? 400;
    this.maxPhraseMs = opts.maxPhraseMs ?? 12000;
    this.threshold = opts.threshold ?? 0.015;
  }

  start(stream: MediaStream): void {
    this.stream = stream;
    this.ctx = new AudioContext();
    void this.ctx.resume().catch(() => {});
    this.source = this.ctx.createMediaStreamSource(stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.source.connect(this.analyser);
    this.loop();
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        /* already stopping */
      }
    }
    this.recorder = null;
    this.source?.disconnect();
    this.source = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.speaking = false;
  }

  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop);
    if (!this.analyser) return;
    const samples = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(samples);
    let sumSquares = 0;
    for (const s of samples) {
      const centered = (s - 128) / 128;
      sumSquares += centered * centered;
    }
    const rms = Math.sqrt(sumSquares / samples.length);
    const now = Date.now();

    if (rms > this.threshold) {
      this.silenceStartMs = 0;
      if (!this.speaking) {
        this.speaking = true;
        this.speechStartMs = now;
        this.beginPhrase(now);
      } else if (now - this.recStartMs > this.maxPhraseMs) {
        this.endPhrase(now); // long continuous speech: flush and keep going
        this.speechStartMs = now;
        this.beginPhrase(now);
      }
    } else if (this.speaking) {
      if (this.silenceStartMs === 0) this.silenceStartMs = now;
      else if (now - this.silenceStartMs > this.silenceMs) {
        this.speaking = false;
        this.endPhrase(now);
      }
    }
  };

  private beginPhrase(now: number): void {
    if (!this.stream) return;
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime } : undefined);
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    // Capture the phrase's speech duration at stop time via a closure ref.
    const phrase = { durationMs: 0 };
    rec.onstop = () => {
      console.debug("[seg] phrase ended, dur=", phrase.durationMs, "ms, chunks=", chunks.length);
      if (phrase.durationMs >= this.minSpeechMs && chunks.length > 0) {
        this.opts.onSegment(new Blob(chunks, { type: chunks[0]!.type || "audio/webm" }));
      }
    };
    this.pendingPhrase = phrase;
    rec.start();
    this.recorder = rec;
    this.recStartMs = now;
  }

  private pendingPhrase: { durationMs: number } | null = null;

  private endPhrase(now: number): void {
    if (this.pendingPhrase) this.pendingPhrase.durationMs = now - this.speechStartMs;
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        /* already stopped */
      }
    }
    this.recorder = null;
  }
}
