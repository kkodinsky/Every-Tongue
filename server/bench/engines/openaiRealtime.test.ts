import { describe, expect, it } from "vitest";
import { SessionError } from "./engine";
import type { SocketLike } from "./geminiLive";
import { buildOpenAiSessionUpdate, OpenAiRealtimeEngine } from "./openaiRealtime";

/// A scripted stand-in for the translation endpoint.
class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  sent: Record<string, any>[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    private readonly behave: (socket: FakeSocket, message: Record<string, any>) => void,
  ) {}
  send(data: string): void {
    const message = JSON.parse(data);
    this.sent.push(message);
    this.behave(this, message);
  }
  close(): void {
    this.readyState = 3;
  }
  reply(message: unknown): void {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(message) }), 0);
  }
  hangUp(code: number): void {
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code, reason: "" }), 0);
  }
  get appended(): Record<string, any>[] {
    return this.sent.filter((m) => m.type === "session.input_audio_buffer.append");
  }
}

function server(behave: (socket: FakeSocket, message: Record<string, any>, index: number) => void, greet = true) {
  const sockets: FakeSocket[] = [];
  const open = (url: string, headers: Record<string, string>): SocketLike => {
    const index = sockets.length;
    const socket = new FakeSocket(url, headers, (s, m) => behave(s, m, index));
    sockets.push(socket);
    if (greet) socket.reply({ type: "session.created" });
    return socket;
  };
  return { sockets, open };
}

const second = new Float32Array(16000).fill(0.1);
const pcm = (samples: number) => Buffer.alloc(samples * 2).toString("base64");
const fast = { apiKey: "test-key", realtimeFactor: 100, chunkMs: 100, drainQuietMs: 40, drainMaxMs: 200, setupTimeoutMs: 200, closeTimeoutMs: 2000 };

describe("OpenAiRealtimeEngine", () => {
  it("configures the session, streams the recording at 24 kHz and collects what comes back", async () => {
    const { sockets, open } = server((socket, message) => {
      if (message.type === "session.update") socket.reply({ type: "session.updated" });
      else if (message.type === "session.close") socket.reply({ type: "session.closed" });
      else if (socket.appended.length === 3) {
        socket.reply({ type: "session.input_transcript.delta", delta: "tere " });
        socket.reply({ type: "session.output_transcript.delta", delta: "hel" });
        socket.reply({ type: "session.output_transcript.delta", delta: "lo" });
        socket.reply({ type: "session.output_audio.delta", delta: pcm(2400) });
      }
    });
    const engine = new OpenAiRealtimeEngine({ ...fast, socket: open });
    const result = await engine.translate({ samples: second, sourceLang: "et", target: "en" });

    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate");
    expect(socket.headers.Authorization).toBe("Bearer test-key");
    expect(socket.sent[0]).toEqual(buildOpenAiSessionUpdate("en", true));
    expect(socket.sent[0]!.session.audio.output.language).toBe("en");
    // One second at 24 kHz in 100 ms pieces: ten of 2400 samples, then silence.
    expect(Buffer.from(socket.appended[0]!.audio, "base64").length).toBe(4800);
    expect(socket.appended.length).toBeGreaterThan(10);
    expect(socket.sent.at(-1)).toEqual({ type: "session.close" });

    expect(result.inputText).toBe("tere");
    expect(result.outputText).toBe("hello");
    expect(result.outputRate).toBe(24000);
    expect(result.outputPcm.length).toBe(4800);
    expect(result.timing.audio).toHaveLength(1);
    expect(result.timing.audio[0]!.dur).toBeCloseTo(0.1);
    expect(result.timing.text.map((m) => m.chars)).toEqual([3, 2]);
    expect(result.timing.clipSeconds).toBe(1);
    expect(result.timing.closes).toEqual([]);
  });

  it("fails the session when the service refuses the setup", async () => {
    const { open } = server((socket, message) => {
      if (message.type === "session.update") socket.reply({ type: "error", error: { code: "invalid_value", message: "bad language" } });
    });
    const engine = new OpenAiRealtimeEngine({ ...fast, socket: open });
    await expect(engine.translate({ samples: second, sourceLang: "et", target: "ru" })).rejects.toThrow(/invalid_value: bad language/);
    await expect(engine.translate({ samples: second, sourceLang: "et", target: "ru" })).rejects.toBeInstanceOf(SessionError);
  });

  it("fails the session when nothing answers", async () => {
    const { open } = server(() => {}, false);
    const engine = new OpenAiRealtimeEngine({ ...fast, setupTimeoutMs: 30, socket: open });
    await expect(engine.translate({ samples: second, sourceLang: "et", target: "en" })).rejects.toThrow(/not configured/);
  });

  it("reopens a session the server hung up on and records the hang-up", async () => {
    const { sockets, open } = server((socket, message, index) => {
      if (message.type === "session.update") socket.reply({ type: "session.updated" });
      else if (message.type === "session.close") socket.reply({ type: "session.closed" });
      else if (index === 0 && socket.appended.length === 2) socket.hangUp(1011);
      else if (index === 1 && socket.appended.length === 1) socket.reply({ type: "session.output_transcript.delta", delta: "after" });
    });
    const engine = new OpenAiRealtimeEngine({ ...fast, socket: open });
    const result = await engine.translate({ samples: second, sourceLang: "et", target: "en" });
    expect(sockets.length).toBe(2);
    expect(result.timing.reconnects).toBe(1);
    expect(result.timing.closes[0]).toMatch(/^1011 at /);
    expect(result.outputText).toBe("after");
  });

  it("stops waiting when the session never says it has closed", async () => {
    const { open } = server((socket, message) => {
      if (message.type === "session.update") socket.reply({ type: "session.updated" });
      else if (socket.appended.length === 2) socket.reply({ type: "session.output_transcript.delta", delta: "said" });
    });
    const engine = new OpenAiRealtimeEngine({ ...fast, closeTimeoutMs: 3000, socket: open });
    const started = Date.now();
    const result = await engine.translate({ samples: second, sourceLang: "et", target: "en" });
    expect(result.outputText).toBe("said");
    // 3000 ms at 100× is 30 ms; well under a second either way.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("sends the recording as it is, with no noise reduction", () => {
    expect((buildOpenAiSessionUpdate("ru", true).session as any).audio.input).toEqual({ transcription: { model: "gpt-realtime-whisper" }, noise_reduction: null });
    expect((buildOpenAiSessionUpdate("ru", false).session as any).audio.input).toEqual({ noise_reduction: null });
  });

  it("writes down an error that left the session open", async () => {
    const { open } = server((socket, message) => {
      if (message.type === "session.update") socket.reply({ type: "session.updated" });
      else if (message.type === "session.close") socket.reply({ type: "session.closed" });
      else if (socket.appended.length === 2) socket.reply({ type: "error", error: { message: "slow down" } });
    });
    const result = await new OpenAiRealtimeEngine({ ...fast, socket: open }).translate({ samples: second, sourceLang: "et", target: "en" });
    expect(result.timing.closes).toHaveLength(1);
    expect(result.timing.closes[0]).toContain("slow down");
  });

  it("offers only the languages the model speaks, from any language", () => {
    const engine = new OpenAiRealtimeEngine({ apiKey: "k" });
    expect(engine.supports("et", "en")).toBe(true);
    expect(engine.supports("et", "ru")).toBe(true);
    expect(engine.supports("en", "et")).toBe(false);
    expect(engine.supports("en", "uk")).toBe(false);
  });

  it("estimates by the minute, transcript included", () => {
    const engine = new OpenAiRealtimeEngine({ apiKey: "k", drainQuietMs: 0 });
    expect(engine.estimateUsd(3600)).toBeCloseTo(60 * 0.051);
    expect(new OpenAiRealtimeEngine({ apiKey: "k", drainQuietMs: 0, transcribe: false }).estimateUsd(60)).toBeCloseTo(0.034);
  });
});
