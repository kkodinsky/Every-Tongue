/// Azure AI Speech translation, through Microsoft's Speech SDK (the only
/// documented way in; there is no published socket protocol).
///
/// Three ways this differs from the speech-to-speech models, each of which a
/// reader of a leaderboard should know:
///
///  - It is TOLD the language being spoken. The others work it out. On a
///    recording in one language that is a head start, and on a room that
///    switches language mid-sentence it is a handicap this benchmark's
///    single-language recordings do not show.
///  - It returns text. Speech would be a second service (a synthesis voice)
///    run after each sentence; that is not done here, so it has no audio
///    timing and what it costs and how long a listener waits are both
///    understated by the synthesis step.
///  - Its text arrives a sentence at a time, when it decides the sentence is
///    over. The timing recorded is of those final sentences, not of the
///    interim guesses it revises on the way.
///
/// A session the service cancels part-way is not reopened: the SDK owns the
/// connection and does its own retrying underneath. What was translated until
/// then is returned and the error is written down.

import { floatToPcm16, INPUT_RATE } from "../audio";
import type { TextMark, TranslateResult } from "../types";
import { SessionError, type Engine, type TranslateRequest } from "./engine";

/// Benchmark language code → the locale Azure recognises speech in. Estonian,
/// Russian, Ukrainian and English were checked against Azure's language table
/// on 2026-12-13; the rest are its standard locale names, and the service
/// refuses a session for one it does not have.
export const AZURE_LOCALES: Readonly<Record<string, string>> = {
  en: "en-US", et: "et-EE", ru: "ru-RU", uk: "uk-UA", de: "de-DE", fr: "fr-FR", es: "es-ES", it: "it-IT",
  pt: "pt-BR", nl: "nl-NL", pl: "pl-PL", fi: "fi-FI", sv: "sv-SE", da: "da-DK", lv: "lv-LV", lt: "lt-LT",
  cs: "cs-CZ", ro: "ro-RO", hu: "hu-HU", tr: "tr-TR", ja: "ja-JP", ko: "ko-KR", zh: "zh-CN", hi: "hi-IN",
  id: "id-ID", vi: "vi-VN", ar: "ar-EG",
};

/// Benchmark language code → the code Azure names a translation by, where the
/// two differ. A target not listed is asked for under its own code, which is
/// what Azure's table shows for Estonian, Russian, Ukrainian and English. The
/// Chinese entry is from memory of that table, not checked; if it is wrong the
/// session fails with a message naming the code, it is not scored as silence.
const AZURE_TARGET_CODES: Readonly<Record<string, string>> = { zh: "zh-Hans" };
const targetCode = (lang: string) => AZURE_TARGET_CODES[base(lang)] ?? base(lang);

/// US dollars per hour of audio. Microsoft's pricing page would not show its
/// numbers when this was written; this is the figure its own documentation
/// uses as an example (up to two target languages included). Check the bill.
const USD_PER_HOUR = 2.5;

/// The part of the Speech SDK this uses, so a test can stand one in.
export interface SpeechSdkLike {
  SpeechTranslationConfig: {
    fromSubscription(key: string, region: string): { speechRecognitionLanguage: string; addTargetLanguage(code: string): void };
  };
  AudioInputStream: { createPushStream(format?: unknown): PushStreamLike };
  AudioStreamFormat: { getWaveFormatPCM(rate: number, bits: number, channels: number): unknown };
  AudioConfig: { fromStreamInput(stream: unknown): unknown };
  TranslationRecognizer: new (config: unknown, audio: unknown) => RecognizerLike;
  ResultReason: { TranslatedSpeech: number };
  CancellationReason: { Error: number };
}

export interface PushStreamLike {
  write(data: ArrayBuffer): void;
  close(): void;
}

interface RecognitionEvent {
  result: { reason: number; text?: string; translations?: { get(code: string): string | undefined } };
}

interface CancelEvent {
  reason: number;
  errorDetails?: string;
}

export interface RecognizerLike {
  recognized: ((sender: unknown, event: RecognitionEvent) => void) | undefined;
  canceled: ((sender: unknown, event: CancelEvent) => void) | undefined;
  sessionStopped: ((sender: unknown, event: unknown) => void) | undefined;
  startContinuousRecognitionAsync(done?: () => void, failed?: (error: string) => void): void;
  stopContinuousRecognitionAsync(done?: () => void, failed?: (error: string) => void): void;
  close(): void;
}

export interface AzureSpeechOptions {
  key: string;
  region: string;
  realtimeFactor?: number;
  chunkMs?: number;
  /// After the recording ends, silence is sent until no sentence has come back
  /// for `drainQuietMs`, or `drainMaxMs` at most. Azure ends a sentence on the
  /// silence after it, so the last one needs this to arrive at all.
  drainQuietMs?: number;
  drainMaxMs?: number;
  setupTimeoutMs?: number;
  stopTimeoutMs?: number;
  /// A stand-in SDK, for testing.
  sdk?: SpeechSdkLike;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const base = (lang: string) => lang.toLowerCase().split("-")[0]!;

export class AzureSpeechEngine implements Engine {
  readonly variant = "azure-speech-translation";
  readonly system = "azure-speech";
  private readonly factor: number;
  private readonly chunkMs: number;
  private readonly drainQuietMs: number;
  private readonly drainMaxMs: number;
  private readonly setupTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private sdk: SpeechSdkLike | null;

  constructor(private readonly options: AzureSpeechOptions) {
    this.factor = options.realtimeFactor ?? 1;
    this.chunkMs = options.chunkMs ?? 100;
    this.drainQuietMs = options.drainQuietMs ?? 6_000;
    this.drainMaxMs = options.drainMaxMs ?? 30_000;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 15_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000;
    this.sdk = options.sdk ?? null;
  }

  supports(sourceLang: string, target: string): boolean {
    return Object.hasOwn(AZURE_LOCALES, base(sourceLang)) && Object.hasOwn(AZURE_LOCALES, base(target));
  }

  describe(): Record<string, unknown> {
    return {
      engine: "azure-speech",
      region: this.options.region,
      caveats: [
        "It is told the language being spoken; the speech-to-speech models work it out.",
        "It returns text only. Its delay and cost leave out the voice a listener would need.",
        "Its delay is to each finished sentence, not to the interim text it revises on the way.",
        "A session it drops is not reopened, as the other two are; what was translated until then is scored.",
      ],
      chunkMs: this.chunkMs,
      realtimeFactor: this.factor,
      drainQuietMs: this.drainQuietMs,
      drainMaxMs: this.drainMaxMs,
    };
  }

  estimateUsd(clipSeconds: number): number {
    return ((clipSeconds + this.drainQuietMs / 1000) / 3600) * USD_PER_HOUR;
  }

  sessionSeconds(clipSeconds: number): number {
    return 1 + (clipSeconds + this.drainQuietMs / 1000) / this.factor;
  }

  private async load(): Promise<SpeechSdkLike> {
    if (!this.sdk) {
      const module = (await import("microsoft-cognitiveservices-speech-sdk")) as unknown as SpeechSdkLike & { default?: SpeechSdkLike };
      this.sdk = module.default?.SpeechTranslationConfig ? module.default : module;
    }
    return this.sdk;
  }

  async translate(request: TranslateRequest): Promise<TranslateResult> {
    const locale = AZURE_LOCALES[base(request.sourceLang)];
    if (!locale) throw new Error(`azure: no locale for source language "${request.sourceLang}"`);
    if (request.samples.length === 0) throw new Error("recording is empty");
    const sdk = await this.load();

    const config = sdk.SpeechTranslationConfig.fromSubscription(this.options.key, this.options.region);
    config.speechRecognitionLanguage = locale;
    const wanted = targetCode(request.target);
    config.addTargetLanguage(wanted);
    const push = sdk.AudioInputStream.createPushStream(sdk.AudioStreamFormat.getWaveFormatPCM(INPUT_RATE, 16, 1));
    const recognizer = new sdk.TranslationRecognizer(config, sdk.AudioConfig.fromStreamInput(push));

    const heard: string[] = [];
    const translated: string[] = [];
    const text: TextMark[] = [];
    const closes: string[] = [];
    let streamStart: number | null = null;
    let sentSeconds = 0;
    let lastOutputAt = 0;
    let failure: string | null = null;
    let misnamed = false;
    let stopped = false;
    let onStopped: (() => void) | null = null;
    const since = () => (streamStart === null ? 0 : (Date.now() - streamStart) / 1000);

    recognizer.recognized = (_sender, event) => {
      if (event.result.reason !== sdk.ResultReason.TranslatedSpeech) return;
      const said = (event.result.text ?? "").trim();
      const raw = event.result.translations?.get(wanted);
      // Speech was heard and there is no translation under the code asked
      // for: the service named it something else. That is this file's mistake,
      // and it must fail loudly, not be scored as a model that said nothing.
      if (raw === undefined && said) {
        failure = `no translation came back under "${wanted}" (asked for ${request.target})`;
        misnamed = true;
        return;
      }
      const out = (raw ?? "").trim();
      if (said) heard.push(said);
      if (out) {
        translated.push(out);
        // One space joins sentences; it is counted so the marks add up to the text.
        text.push({ t: since(), chars: out.length + (translated.length > 1 ? 1 : 0) });
        lastOutputAt = Date.now();
      }
    };
    recognizer.canceled = (_sender, event) => {
      // Cancelled for any reason but an error is the stream ending, which is us.
      if (event.reason !== sdk.CancellationReason.Error) return;
      failure = event.errorDetails?.trim() || "cancelled with an error";
      closes.push(`error at ${sentSeconds.toFixed(1)}s: ${failure}`);
    };
    recognizer.sessionStopped = () => {
      stopped = true;
      onStopped?.();
    };

    const chunkSamples = Math.round((INPUT_RATE * this.chunkMs) / 1000);
    const pcm = floatToPcm16(request.samples);
    const slice = (from: number, to: number): ArrayBuffer => {
      const part = pcm.subarray(from * 2, Math.min(pcm.length, to * 2));
      return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) as ArrayBuffer;
    };
    const silence = new ArrayBuffer(chunkSamples * 2);
    const step = this.chunkMs / this.factor;
    const opened = Date.now();

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new SessionError(`recognition did not start in ${this.setupTimeoutMs} ms`)), this.setupTimeoutMs);
        recognizer.startContinuousRecognitionAsync(
          () => (clearTimeout(timer), resolve()),
          (error) => (clearTimeout(timer), reject(new SessionError(`could not start: ${error}`))),
        );
      });
      const setupMs = Date.now() - opened;

      streamStart = Date.now();
      for (let i = 0, n = 0; i < request.samples.length; i += chunkSamples, n++) {
        const wait = streamStart + n * step - Date.now();
        if (wait > 0) await sleep(wait);
        // A key the service refuses, or a session it dropped: nothing sent
        // after this would be heard.
        if (failure !== null || stopped) break;
        push.write(slice(i, i + chunkSamples));
        sentSeconds = Math.min(request.samples.length, i + chunkSamples) / INPUT_RATE;
      }
      if (failure !== null && (misnamed || translated.length === 0)) throw new SessionError(failure);

      const ended = Date.now();
      const quietFrom = () => Math.max(ended, lastOutputAt);
      for (let n = 0; failure === null && !stopped; n++) {
        const now = Date.now();
        if (now - ended >= this.drainMaxMs || now - quietFrom() >= this.drainQuietMs) break;
        push.write(silence.slice(0));
        const wait = ended + (n + 1) * step - Date.now();
        if (wait > 0) await sleep(wait);
      }
      if (failure !== null && (misnamed || translated.length === 0)) throw new SessionError(failure);

      push.close();
      if (!stopped) {
        const done = new Promise<void>((resolve) => {
          onStopped = resolve;
        });
        recognizer.stopContinuousRecognitionAsync(undefined, () => onStopped?.());
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.stopTimeoutMs)))]);
        clearTimeout(timer);
      }

      return {
        inputText: heard.join(" "),
        outputText: translated.join(" "),
        outputPcm: Buffer.alloc(0),
        outputRate: INPUT_RATE,
        timing: {
          setupMs,
          realtimeFactor: this.factor,
          clipSeconds: request.samples.length / INPUT_RATE,
          audio: [],
          text,
          reconnects: 0,
          closes,
        },
      };
    } finally {
      try {
        recognizer.close();
      } catch {
        /* already closed */
      }
    }
  }
}
