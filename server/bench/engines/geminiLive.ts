/// Gemini Live translate, driven the way the console drives it.
///
/// The setup message and the message parser are IMPORTED from the console
/// (web/src/lib/geminiLive.ts), not copied. A benchmark that kept its own copy
/// would go on measuring last month's setup after the console changed, and
/// nothing would say so.
///
/// The recording is played to the model at the speed it was spoken. That is
/// not a nicety: a live model paces its output on the audio clock, and one fed
/// a file as fast as the socket will take it is being measured on a speaker
/// who talks at twenty times human speed.

import { createHash } from "node:crypto";
import {
  buildAudioChunk,
  buildGeminiSetup,
  GEMINI_INPUT_RATE,
  GEMINI_OUTPUT_RATE,
  geminiWsUrl,
  isGeminiTarget,
  parseGeminiMessage,
} from "../../web/src/lib/geminiLive";
import type { GeminiLiveModelId } from "../../web/src/lib/geminiModels";
import { floatToPcm16 } from "../audio";
import type { AudioMark, TextMark, TranslateResult } from "../types";
import { SessionError, type Engine, type TranslateRequest } from "./engine";

/// The part of a WebSocket this needs, so a test can stand one in.
export interface SocketLike {
  binaryType: string;
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

const OPEN = 1;

export interface GeminiLiveOptions {
  apiKey: string;
  model: GeminiLiveModelId;
  /// Sent as the session's systemInstruction, as the console sends a church's
  /// glossary. A different glossary is a different variant.
  glossary?: string | null;
  /// 1 plays the recording at the speed it was spoken. Anything else is for
  /// testing this file; timing is not scored and quality should not be trusted.
  realtimeFactor?: number;
  /// Input per socket message. Defaults to the console's own batch, 250 ms
  /// (SEND_BATCH_SAMPLES in web/src/channel/geminiChannel.ts, which is private
  /// to a browser module and so is repeated here rather than imported).
  chunkMs?: number;
  /// After the recording ends the engine keeps sending silence, as an open
  /// microphone would, and waits for the translation to finish: until nothing
  /// has come back for `drainQuietMs`, or `drainMaxMs` at most.
  drainQuietMs?: number;
  drainMaxMs?: number;
  setupTimeoutMs?: number;
  /// Reopen a session the server hung up on at most this many times.
  maxReconnects?: number;
  /// A stand-in server's address, for testing. The key is not sent to it.
  url?: string;
  socket?: (url: string) => SocketLike;
}

/// US dollars per million audio tokens and tokens per second of audio, from
/// Google's pricing page as read on 2026-12-03. Both live translate models were
/// priced the same. Only the pre-run estimate uses these; check the bill.
const USD_PER_M_INPUT = 3.5;
const USD_PER_M_OUTPUT = 21;
const TOKENS_PER_SECOND = 25;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function decodeFrame(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return null;
}

export function shortModel(model: string): string {
  return model.replace(/^models\//, "");
}

export class GeminiLiveEngine implements Engine {
  readonly variant: string;
  readonly system = "gemini-live";
  private readonly glossary: string | null;
  private readonly factor: number;
  private readonly chunkMs: number;
  private readonly drainQuietMs: number;
  private readonly drainMaxMs: number;
  private readonly setupTimeoutMs: number;
  private readonly maxReconnects: number;
  private readonly open: (url: string) => SocketLike;
  /// Set once the model has refused `contextWindowCompression` (1007 before
  /// setupComplete), so later sessions do not pay a failed connect each.
  private capRefused = false;

  constructor(private readonly options: GeminiLiveOptions) {
    this.glossary = options.glossary?.trim() || null;
    this.factor = options.realtimeFactor ?? 1;
    this.chunkMs = options.chunkMs ?? 250;
    this.drainQuietMs = options.drainQuietMs ?? 6_000;
    this.drainMaxMs = options.drainMaxMs ?? 30_000;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 15_000;
    this.maxReconnects = options.maxReconnects ?? 5;
    this.open = options.socket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    const glossaryTag = this.glossary
      ? `+glossary-${createHash("sha256").update(this.glossary).digest("hex").slice(0, 6)}`
      : "";
    this.variant = `${shortModel(options.model)}${glossaryTag}`;
  }

  /// The model detects the language spoken, so any source will do.
  supports(_sourceLang: string, target: string): boolean {
    return isGeminiTarget(target);
  }

  describe(): Record<string, unknown> {
    return {
      engine: "gemini-live",
      model: this.options.model,
      glossary: this.glossary,
      // The console asks for the session-cap lift and drops it if refused; so
      // does this. Shown with the lift on, which is what is tried first.
      setup: buildGeminiSetup("<target>", this.options.model, this.glossary, { liftSessionCap: true }),
      chunkMs: this.chunkMs,
      realtimeFactor: this.factor,
      drainQuietMs: this.drainQuietMs,
      drainMaxMs: this.drainMaxMs,
    };
  }

  /// Input is the recording plus the silence sent while the model finishes,
  /// taken at its minimum (a session that is still talking sends more). Output
  /// assumes translated speech for the length of the recording. The judge and
  /// any retried sessions are not in this figure.
  estimateUsd(clipSeconds: number): number {
    const inputSeconds = clipSeconds + this.drainQuietMs / 1000;
    return (TOKENS_PER_SECOND * (inputSeconds * USD_PER_M_INPUT + clipSeconds * USD_PER_M_OUTPUT)) / 1e6;
  }

  sessionSeconds(clipSeconds: number): number {
    // A second to connect and be acknowledged, then the recording, then the wait.
    return 1 + (clipSeconds + this.drainQuietMs / 1000) / this.factor;
  }

  private url(): string {
    return this.options.url ?? geminiWsUrl(this.options.apiKey);
  }

  /// One socket, set up and acknowledged. Rejects with the close code when the
  /// server refuses it.
  private connectOnce(
    target: string,
    liftSessionCap: boolean,
    onMessage: (message: unknown) => void,
    onClose: (code: number, reason: string) => void,
  ): Promise<{ socket: SocketLike; setupMs: number }> {
    return new Promise((resolve, reject) => {
      const opened = Date.now();
      let ready = false;
      let settled = false;
      const socket = this.open(this.url());
      // Not Blob: a Blob is read asynchronously, and audio would be stored in
      // the order the reads finished rather than the order it arrived.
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
      const timer = setTimeout(
        () => fail(new SessionError(`no setupComplete in ${this.setupTimeoutMs} ms`)),
        this.setupTimeoutMs,
      );
      socket.onopen = () => {
        socket.send(JSON.stringify(buildGeminiSetup(target, this.options.model, this.glossary, { liftSessionCap })));
      };
      socket.onmessage = (event) => {
        const text = decodeFrame(event.data);
        if (text === null) return;
        let message: unknown;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (!ready) {
          if (parseGeminiMessage(message).some((e) => e.kind === "setupComplete")) {
            ready = true;
            settled = true;
            clearTimeout(timer);
            resolve({ socket, setupMs: Date.now() - opened });
          }
          return;
        }
        onMessage(message);
      };
      socket.onclose = (event) => {
        const reason = event.reason ?? "";
        if (!ready) fail(new SessionError(`closed ${event.code} ${reason}`.trim(), event.code));
        else onClose(event.code, reason);
      };
      socket.onerror = () => {
        /* a close always follows, and carries the code */
      };
    });
  }

  private async connect(
    target: string,
    onMessage: (message: unknown) => void,
    onClose: (code: number, reason: string) => void,
  ): Promise<{ socket: SocketLike; setupMs: number; capLifted: boolean }> {
    if (!this.capRefused) {
      try {
        return { ...(await this.connectOnce(target, true, onMessage, onClose)), capLifted: true };
      } catch (e) {
        // 1007 is this API refusing a setup field, and the cap lift is the only
        // optional one sent. Anything else is a real failure.
        if (!(e instanceof SessionError) || e.code !== 1007) throw e;
        this.capRefused = true;
      }
    }
    return { ...(await this.connectOnce(target, false, onMessage, onClose)), capLifted: false };
  }

  async translate(request: TranslateRequest): Promise<TranslateResult> {
    const chunkSamples = Math.round((GEMINI_INPUT_RATE * this.chunkMs) / 1000);
    const pcm = floatToPcm16(request.samples);
    const chunks: string[] = [];
    for (let i = 0; i < request.samples.length; i += chunkSamples) {
      chunks.push(pcm.subarray(i * 2, (i + chunkSamples) * 2).toString("base64"));
    }
    if (chunks.length === 0) throw new Error("recording is empty");
    const silence = buildAudioChunk(Buffer.alloc(chunkSamples * 2).toString("base64"));
    const step = this.chunkMs / this.factor;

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

    const since = () => (streamStart === null ? 0 : (Date.now() - streamStart) / 1000);
    const onMessage = (message: unknown) => {
      for (const event of parseGeminiMessage(message)) {
        if (event.kind === "inputDelta") inputText += event.text;
        else if (event.kind === "outputDelta") {
          outputText += event.text;
          text.push({ t: since(), chars: event.text.length });
          lastOutputAt = Date.now();
        } else if (event.kind === "audio") {
          const bytes = Buffer.from(event.base64, "base64");
          output.push(bytes);
          audio.push({ t: since(), dur: bytes.length / 2 / GEMINI_OUTPUT_RATE });
          lastOutputAt = Date.now();
        } else if (event.kind === "goAway") {
          closes.push(`goAway at ${sentSeconds.toFixed(1)}s`);
        }
      }
    };
    // Assigned inside openSession; the cast keeps TypeScript from deciding it stays null.
    let socket = null as SocketLike | null;
    /// A session whose close event knows which socket it belongs to. A socket
    /// can read as closed before its close event is delivered; by then the
    /// replacement is already open, and that late event must not take the
    /// replacement down with it.
    const openSession = async () => {
      const mine: { socket: SocketLike | null } = { socket: null };
      const session = await this.connect(request.target, onMessage, (code, reason) => {
        closes.push(`${code}${reason ? ` ${reason}` : ""} at ${sentSeconds.toFixed(1)}s`);
        if (mine.socket === socket) dropped = true;
      });
      mine.socket = session.socket;
      socket = session.socket;
      return session;
    };

    const first = await openSession();
    const { setupMs } = first;
    // False if any session of this translation ran without the lift.
    let capLifted = first.capLifted;
    try {
      streamStart = Date.now();
      for (let i = 0; i < chunks.length; i++) {
        const wait = streamStart + i * step - Date.now();
        if (wait > 0) await sleep(wait);
        if (dropped || socket?.readyState !== OPEN) {
          // The session cap, or the network. The console reopens at once and so
          // does this. What was said meanwhile is lost, as it is in a room: skip
          // to where the speaker is now instead of sending a burst that would
          // flatter the next latency numbers.
          if (reconnects >= this.maxReconnects) {
            throw new SessionError(`server hung up ${reconnects + 1} times: ${closes.join("; ")}`);
          }
          dropped = false;
          reconnects += 1;
          // Let go of the dead socket first, so its close event, if it has not
          // been delivered yet, cannot be mistaken for the new session's.
          socket = null;
          capLifted = (await openSession()).capLifted && capLifted;
          i = Math.min(chunks.length - 1, Math.max(i, Math.floor((Date.now() - streamStart) / step)));
        }
        socket!.send(JSON.stringify(buildAudioChunk(chunks[i]!)));
        sentSeconds = Math.min(request.samples.length, (i + 1) * chunkSamples) / GEMINI_INPUT_RATE;
      }

      // The recording is over; the microphone is not. Silence keeps arriving
      // while the model finishes what it was saying, exactly as in a service.
      const ended = Date.now();
      const quietFrom = () => Math.max(ended, lastOutputAt);
      for (let n = 0; ; n++) {
        const now = Date.now();
        if (dropped || socket!.readyState !== OPEN) break;
        if (now - ended >= this.drainMaxMs || now - quietFrom() >= this.drainQuietMs) break;
        socket!.send(JSON.stringify(silence));
        const wait = ended + (n + 1) * step - Date.now();
        if (wait > 0) await sleep(wait);
      }
    } finally {
      // Ours, not the server's: do not record it as a hang-up.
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
      outputRate: GEMINI_OUTPUT_RATE,
      timing: {
        setupMs,
        realtimeFactor: this.factor,
        clipSeconds: request.samples.length / GEMINI_INPUT_RATE,
        audio,
        text,
        reconnects,
        closes,
        // What THIS session was opened with, not what the engine has learned since.
        capLifted,
      },
    };
  }
}
