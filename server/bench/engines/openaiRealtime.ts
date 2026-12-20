/// OpenAI's realtime translation model, over its WebSocket.
///
/// Protocol as documented on 2026-12-13 (the realtime translation guide and
/// its event reference): a dedicated endpoint, /v1/realtime/translations, whose
/// sessions take only a target language. The source is detected, there is no
/// prompt or glossary, and audio goes in and comes out as 24 kHz PCM16.
///
/// Played at the speed it was spoken, for the reason given in geminiLive.ts.

import WebSocket from "ws";
import { floatToPcm16, INPUT_RATE, resample } from "../audio";
import type { AudioMark, TextMark, TranslateResult } from "../types";
import { SessionError, type Engine, type TranslateRequest } from "./engine";
import type { SocketLike } from "./geminiLive";

export const OPENAI_TRANSLATE_MODEL = "gpt-realtime-translate";
const TRANSCRIBE_MODEL = "gpt-realtime-whisper";
const RATE = 24000;
const OPEN = 1;

/// The languages the model speaks. It hears many more. From the model's
/// documentation; a target outside this list is refused by the service.
export const OPENAI_TARGETS: readonly string[] = ["en", "es", "pt", "fr", "ja", "ru", "zh", "de", "ko", "hi", "id", "vi", "it"];

/// US dollars per minute of audio, from the model pages as read on 2026-12-13.
/// Whether the transcript of the speaker is billed on top of translation is not
/// stated there; the estimate assumes it is. Only the pre-run estimate and the
/// leaderboard's cost column use these; check the bill.
const USD_PER_MINUTE = 0.034;
const USD_PER_MINUTE_TRANSCRIPT = 0.017;

export interface OpenAiRealtimeOptions {
  apiKey: string;
  model?: string;
  /// Ask for a transcript of the speaker as well. It is what the hearing error
  /// rate is measured on; without it that column is empty.
  transcribe?: boolean;
  realtimeFactor?: number;
  /// Input per socket message. The documentation asks for 200 ms.
  chunkMs?: number;
  /// After the recording ends the engine keeps sending silence, as an open
  /// microphone would, until nothing has come back for `drainQuietMs`, or
  /// `drainMaxMs` at most. Then it asks the session to close, which flushes
  /// what is pending, and waits up to `closeTimeoutMs` for that.
  drainQuietMs?: number;
  drainMaxMs?: number;
  closeTimeoutMs?: number;
  setupTimeoutMs?: number;
  maxReconnects?: number;
  /// A stand-in server's address, for testing.
  url?: string;
  socket?: (url: string, headers: Record<string, string>) => SocketLike;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function decodeFrame(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  return null;
}

export function buildOpenAiSessionUpdate(target: string, transcribe: boolean): Record<string, unknown> {
  return {
    type: "session.update",
    session: {
      audio: {
        // No noise reduction: every engine is sent the recording as it is.
        input: transcribe ? { transcription: { model: TRANSCRIBE_MODEL }, noise_reduction: null } : { noise_reduction: null },
        output: { language: target },
      },
    },
  };
}

interface Session {
  socket: SocketLike;
  setupMs: number;
}

export class OpenAiRealtimeEngine implements Engine {
  readonly variant: string;
  readonly system = "openai-realtime";
  private readonly model: string;
  private readonly transcribe: boolean;
  private readonly factor: number;
  private readonly chunkMs: number;
  private readonly drainQuietMs: number;
  private readonly drainMaxMs: number;
  private readonly closeTimeoutMs: number;
  private readonly setupTimeoutMs: number;
  private readonly maxReconnects: number;
  private readonly open: (url: string, headers: Record<string, string>) => SocketLike;

  constructor(private readonly options: OpenAiRealtimeOptions) {
    this.model = options.model ?? OPENAI_TRANSLATE_MODEL;
    this.transcribe = options.transcribe ?? true;
    this.factor = options.realtimeFactor ?? 1;
    this.chunkMs = options.chunkMs ?? 200;
    this.drainQuietMs = options.drainQuietMs ?? 6_000;
    this.drainMaxMs = options.drainMaxMs ?? 30_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 15_000;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 15_000;
    this.maxReconnects = options.maxReconnects ?? 5;
    this.open = options.socket ?? ((url, headers) => new WebSocket(url, { headers }) as unknown as SocketLike);
    this.variant = this.model;
  }

  /// The model detects the language spoken, so any source will do.
  supports(_sourceLang: string, target: string): boolean {
    return OPENAI_TARGETS.includes(target.toLowerCase().split("-")[0]!);
  }

  describe(): Record<string, unknown> {
    return {
      engine: "openai-realtime",
      model: this.model,
      setup: buildOpenAiSessionUpdate("<target>", this.transcribe),
      inputRate: RATE,
      chunkMs: this.chunkMs,
      realtimeFactor: this.factor,
      drainQuietMs: this.drainQuietMs,
      drainMaxMs: this.drainMaxMs,
    };
  }

  estimateUsd(clipSeconds: number): number {
    const minutes = (clipSeconds + this.drainQuietMs / 1000) / 60;
    return minutes * (USD_PER_MINUTE + (this.transcribe ? USD_PER_MINUTE_TRANSCRIPT : 0));
  }

  sessionSeconds(clipSeconds: number): number {
    return 1 + (clipSeconds + this.drainQuietMs / 1000) / this.factor;
  }

  private url(): string {
    return this.options.url ?? `wss://api.openai.com/v1/realtime/translations?model=${encodeURIComponent(this.model)}`;
  }

  /// One socket, configured and acknowledged: `session.created`, then our
  /// `session.update`, then `session.updated`.
  private connect(
    target: string,
    onEvent: (event: Record<string, unknown>) => void,
    onClose: (code: number, reason: string) => void,
  ): Promise<Session> {
    return new Promise((resolve, reject) => {
      const opened = Date.now();
      let ready = false;
      let settled = false;
      const socket = this.open(this.url(), { Authorization: `Bearer ${this.options.apiKey}` });
      socket.binaryType = "arraybuffer";
      const fail = (error: SessionError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          /* already closed */
        }
        reject(error);
      };
      const timer = setTimeout(() => fail(new SessionError(`session not configured in ${this.setupTimeoutMs} ms`)), this.setupTimeoutMs);
      socket.onmessage = (message) => {
        const text = decodeFrame(message.data);
        if (text === null) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        if (ready) return void onEvent(event);
        if (event.type === "session.created") {
          socket.send(JSON.stringify(buildOpenAiSessionUpdate(target, this.transcribe)));
        } else if (event.type === "session.updated") {
          ready = true;
          settled = true;
          clearTimeout(timer);
          resolve({ socket, setupMs: Date.now() - opened });
        } else if (event.type === "error") {
          fail(new SessionError(`refused: ${errorMessage(event)}`));
        }
      };
      socket.onclose = (event) => {
        const reason = String(event.reason ?? "");
        if (!ready) fail(new SessionError(`closed ${event.code} ${reason}`.trim(), event.code));
        else onClose(event.code, reason);
      };
      socket.onerror = (event) => {
        // `ws` reports a refused handshake (a bad key is a 401) here, and may
        // not follow it with a close that says why.
        const message = (event as { message?: unknown } | null)?.message;
        if (!ready) fail(new SessionError(`could not connect${typeof message === "string" ? `: ${message}` : ""}`));
      };
    });
  }

  async translate(request: TranslateRequest): Promise<TranslateResult> {
    const samples = resample(request.samples, INPUT_RATE, RATE);
    const chunkSamples = Math.round((RATE * this.chunkMs) / 1000);
    const pcm = floatToPcm16(samples);
    const append = (base64: string) => JSON.stringify({ type: "session.input_audio_buffer.append", audio: base64 });
    const chunks: string[] = [];
    for (let i = 0; i < samples.length; i += chunkSamples) chunks.push(append(pcm.subarray(i * 2, (i + chunkSamples) * 2).toString("base64")));
    if (chunks.length === 0) throw new Error("recording is empty");
    const silence = append(Buffer.alloc(chunkSamples * 2).toString("base64"));
    const step = this.chunkMs / this.factor;
    const clipSeconds = request.samples.length / INPUT_RATE;

    let inputText = "";
    let outputText = "";
    const output: Buffer[] = [];
    const audio: AudioMark[] = [];
    const text: TextMark[] = [];
    const closes: string[] = [];
    let reconnects = 0;
    let streamStart: number | null = null;
    let sentSeconds = 0;
    let lastOutputAt = 0;
    let dropped = false;
    let closedByServer: (() => void) | null = null;

    const since = () => (streamStart === null ? 0 : (Date.now() - streamStart) / 1000);
    const onEvent = (event: Record<string, unknown>) => {
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (event.type === "session.input_transcript.delta") inputText += delta;
      else if (event.type === "session.output_transcript.delta") {
        outputText += delta;
        if (delta.length > 0) text.push({ t: since(), chars: delta.length });
        lastOutputAt = Date.now();
      } else if (event.type === "session.output_audio.delta") {
        const bytes = Buffer.from(delta, "base64");
        if (bytes.length === 0) return;
        output.push(bytes);
        audio.push({ t: since(), dur: bytes.length / 2 / RATE });
        lastOutputAt = Date.now();
      } else if (event.type === "error") {
        // Most errors leave the session open. Written down, so the translation
        // is counted as one that something went wrong during.
        closes.push(`error ${errorMessage(event)} at ${sentSeconds.toFixed(1)}s`);
      } else if (event.type === "session.closed") {
        closedByServer?.();
      }
    };

    let socket = null as SocketLike | null;
    let closing = false;
    const openSession = async () => {
      const mine: { socket: SocketLike | null } = { socket: null };
      const session = await this.connect(request.target, onEvent, (code, reason) => {
        closedByServer?.();
        // A close we asked for is not a hang-up.
        if (closing) return;
        closes.push(`${code}${reason ? ` ${reason}` : ""} at ${sentSeconds.toFixed(1)}s`);
        if (mine.socket === socket) dropped = true;
      });
      mine.socket = session.socket;
      socket = session.socket;
      return session;
    };

    const { setupMs } = await openSession();
    try {
      streamStart = Date.now();
      for (let i = 0; i < chunks.length; i++) {
        const wait = streamStart + i * step - Date.now();
        if (wait > 0) await sleep(wait);
        if (dropped || socket?.readyState !== OPEN) {
          if (reconnects >= this.maxReconnects) {
            throw new SessionError(`server hung up ${reconnects + 1} times: ${closes.join("; ")}`);
          }
          dropped = false;
          reconnects += 1;
          socket = null;
          await openSession();
          // What was said while the session was down is lost, as in a room.
          i = Math.min(chunks.length - 1, Math.max(i, Math.floor((Date.now() - streamStart) / step)));
        }
        socket!.send(chunks[i]!);
        sentSeconds = Math.min(clipSeconds, ((i + 1) * this.chunkMs) / 1000);
      }

      // The recording is over; the microphone is not.
      const ended = Date.now();
      const quietFrom = () => Math.max(ended, lastOutputAt);
      for (let n = 0; ; n++) {
        const now = Date.now();
        if (dropped || socket!.readyState !== OPEN) break;
        if (now - ended >= this.drainMaxMs || now - quietFrom() >= this.drainQuietMs) break;
        socket!.send(silence);
        const wait = ended + (n + 1) * step - Date.now();
        if (wait > 0) await sleep(wait);
      }

      // Ask for whatever is still pending, and wait for the session to say it
      // has closed.
      if (!dropped && socket!.readyState === OPEN) {
        closing = true;
        const done = new Promise<void>((resolve) => {
          closedByServer = resolve;
        });
        socket!.send(JSON.stringify({ type: "session.close" }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.closeTimeoutMs / this.factor)))]);
        clearTimeout(timer);
      }
    } finally {
      closing = true;
      const last = socket as SocketLike | null;
      if (last) last.onclose = null;
      try {
        last?.close();
      } catch {
        /* already closed */
      }
    }

    return {
      inputText: inputText.trim(),
      outputText: outputText.trim(),
      outputPcm: Buffer.concat(output),
      outputRate: RATE,
      timing: { setupMs, realtimeFactor: this.factor, clipSeconds, audio, text, reconnects, closes },
    };
  }
}

function errorMessage(event: Record<string, unknown>): string {
  const error = event.error;
  if (typeof error === "object" && error !== null) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return [code, message].filter((part) => typeof part === "string" && part).join(": ") || "unknown error";
  }
  return "unknown error";
}
