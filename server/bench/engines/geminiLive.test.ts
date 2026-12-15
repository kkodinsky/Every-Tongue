import { describe, expect, it } from "vitest";
import { buildGeminiSetup } from "../../web/src/lib/geminiLive";
import { SessionError } from "./engine";
import { GeminiLiveEngine, type SocketLike } from "./geminiLive";

/// A scripted stand-in for the Live API. `behave` decides what each new socket
/// does when it receives a message.
class Server {
  sockets: FakeSocket[] = [];
  constructor(readonly behave: (socket: FakeSocket, message: Record<string, any>, index: number) => void) {}
  open = (url: string): SocketLike => {
    const socket = new FakeSocket(this, this.sockets.length, url);
    this.sockets.push(socket);
    setTimeout(() => socket.onopen?.({}), 0);
    return socket;
  };
}

class FakeSocket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  sent: Record<string, any>[] = [];
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(
    private readonly server: Server,
    readonly index: number,
    readonly url: string,
  ) {}
  send(data: string): void {
    const message = JSON.parse(data);
    this.sent.push(message);
    this.server.behave(this, message, this.index);
  }
  close(): void {
    this.readyState = 3;
  }
  /// Frames arrive as binary, as they do from Google.
  reply(message: unknown): void {
    const bytes = new TextEncoder().encode(JSON.stringify(message));
    setTimeout(() => this.onmessage?.({ data: bytes.buffer }), 0);
  }
  hangUp(code: number, reason = ""): void {
    this.readyState = 3;
    setTimeout(() => this.onclose?.({ code, reason }), 0);
  }
  get audioChunks(): number {
    return this.sent.filter((m) => m.realtimeInput).length;
  }
}

const pcm = (samples: number) => Buffer.alloc(samples * 2).toString("base64");
const second = new Float32Array(16000).fill(0.1);
const MODEL = "models/gemini-4-live-translate" as const;
// 100× speed and short drains: a one-second recording takes about 10 ms.
// 100 ms pieces here so that a one-second recording is ten of them; the default is the console's 250.
const fast = { apiKey: "test-key", model: MODEL, realtimeFactor: 100, chunkMs: 100, drainQuietMs: 40, drainMaxMs: 200, setupTimeoutMs: 200 };

function translating(socket: FakeSocket, message: Record<string, any>): void {
  if (message.setup) return socket.reply({ setupComplete: {} });
  if (socket.audioChunks === 3) {
    socket.reply({ serverContent: { inputTranscription: { text: "tere " } } });
    socket.reply({
      serverContent: { outputTranscription: { text: "hello " }, modelTurn: { parts: [{ inlineData: { data: pcm(2400) } }] } },
    });
  }
  if (socket.audioChunks === 8) {
    socket.reply({ serverContent: { inputTranscription: { text: "maailm" }, outputTranscription: { text: "world" } } });
    socket.reply({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm(4800) } }] } } });
  }
}

describe("GeminiLiveEngine", () => {
  it("sends the console's own setup message, with the session-cap lift", async () => {
    const server = new Server(translating);
    await new GeminiLiveEngine({ ...fast, socket: server.open, glossary: "Paulus = Paul" }).translate({ samples: second, sourceLang: "et", target: "en" });
    expect(server.sockets[0]!.sent[0]).toEqual(buildGeminiSetup("en", MODEL, "Paulus = Paul", { liftSessionCap: true }));
    expect(server.sockets[0]!.url).toContain("key=test-key");
  });

  it("streams the recording in 100 ms pieces and collects both transcripts and the audio", async () => {
    const server = new Server(translating);
    const result = await new GeminiLiveEngine({ ...fast, socket: server.open }).translate({ samples: second, sourceLang: "et", target: "en" });
    const socket = server.sockets[0]!;
    const first = socket.sent[1]!.realtimeInput.audio;
    expect(first.mimeType).toBe("audio/pcm;rate=16000");
    expect(Buffer.from(first.data, "base64").length).toBe(3200);
    expect(result.inputText).toBe("tere maailm");
    expect(result.outputText).toBe("hello world");
    expect(result.outputPcm.length).toBe((2400 + 4800) * 2);
    expect(result.outputRate).toBe(24000);
    expect(result.timing.clipSeconds).toBe(1);
    expect(result.timing.audio.map((m) => +m.dur.toFixed(2))).toEqual([0.1, 0.2]);
    expect(result.timing.text.map((m) => m.chars)).toEqual([6, 5]);
    expect(result.timing.reconnects).toBe(0);
    expect(result.timing.closes).toEqual([]);
    expect(result.timing.capLifted).toBe(true);
  });

  it("sends the console's quarter-second pieces unless told otherwise", async () => {
    const server = new Server((socket, message) => {
      if (message.setup) socket.reply({ setupComplete: {} });
    });
    const { chunkMs: _, ...consoleSized } = fast;
    await new GeminiLiveEngine({ ...consoleSized, socket: server.open }).translate({ samples: second, sourceLang: "et", target: "en" });
    const pieces = server.sockets[0]!.sent.filter((m) => m.realtimeInput);
    expect(Buffer.from(pieces[0]!.realtimeInput.audio.data, "base64").length).toBe(4000 * 2);
    expect(new GeminiLiveEngine({ apiKey: "k", model: MODEL }).describe().chunkMs).toBe(250);
  });

  it("sends the recording at the pace it was spoken, not all at once", async () => {
    const stamps: number[] = [];
    const server = new Server((socket, message) => {
      if (message.setup) return socket.reply({ setupComplete: {} });
      stamps.push(performance.now());
    });
    // Ten times real time: a one-second recording should take about 100 ms to send.
    await new GeminiLiveEngine({ ...fast, realtimeFactor: 10, socket: server.open }).translate({ samples: second, sourceLang: "et", target: "en" });
    const recording = stamps.slice(0, 10);
    const took = recording.at(-1)! - recording[0]!;
    expect(took).toBeGreaterThan(60);
    expect(took).toBeLessThan(400);
  });

  it("keeps sending silence after the recording so the model can finish", async () => {
    const server = new Server(translating);
    await new GeminiLiveEngine({ ...fast, socket: server.open }).translate({ samples: second, sourceLang: "et", target: "en" });
    const chunks = server.sockets[0]!.sent.filter((m) => m.realtimeInput);
    expect(chunks.length).toBeGreaterThan(10);
    const last = Buffer.from(chunks.at(-1)!.realtimeInput.audio.data, "base64");
    expect(last.every((byte) => byte === 0)).toBe(true);
  });

  it("drops the session-cap lift when the model refuses it, and remembers", async () => {
    const server = new Server((socket, message) => {
      if (message.setup?.contextWindowCompression) return socket.hangUp(1007, "unknown field");
      translating(socket, message);
    });
    const engine = new GeminiLiveEngine({ ...fast, socket: server.open });
    const result = await engine.translate({ samples: second, sourceLang: "et", target: "ru" });
    expect(result.outputText).toBe("hello world");
    expect(server.sockets.length).toBe(2);
    expect(server.sockets[1]!.sent[0]).toEqual(buildGeminiSetup("ru", MODEL, null, { liftSessionCap: false }));
    // The refused attempt was never a session: it is not a reconnect.
    expect(result.timing.reconnects).toBe(0);
    expect(result.timing.capLifted).toBe(false);
    await engine.translate({ samples: second, sourceLang: "et", target: "ru" });
    expect(server.sockets.length).toBe(3);
  });

  it("reopens a session the server hangs up on, and records that it did", async () => {
    const server = new Server((socket, message, index) => {
      if (message.setup) return socket.reply({ setupComplete: {} });
      if (index === 0 && socket.audioChunks === 4) return socket.hangUp(1008, "session duration expired");
      if (index === 1 && socket.audioChunks === 2) socket.reply({ serverContent: { outputTranscription: { text: "after" } } });
    });
    const result = await new GeminiLiveEngine({ ...fast, socket: server.open }).translate({ samples: second, sourceLang: "et", target: "en" });
    expect(result.timing.reconnects).toBe(1);
    expect(result.timing.closes).toHaveLength(1);
    expect(result.timing.closes[0]).toMatch(/^1008 session duration expired at 0\.\ds$/);
    expect(result.outputText).toBe("after");
  });

  it("gives up on a server that keeps hanging up", async () => {
    const server = new Server((socket, message) => {
      if (message.setup) return socket.reply({ setupComplete: {} });
      socket.hangUp(1011);
    });
    const engine = new GeminiLiveEngine({ ...fast, socket: server.open, maxReconnects: 2 });
    // Long enough that the recording cannot run out before the third hang-up.
    const minute = new Float32Array(16000 * 60).fill(0.1);
    await expect(engine.translate({ samples: minute, sourceLang: "et", target: "en" })).rejects.toThrow(/hung up 3 times/);
  });

  it("fails as a session error when the key is refused or nothing answers", async () => {
    const refused = new Server((socket) => socket.hangUp(1008, "API key not valid"));
    const error = await new GeminiLiveEngine({ ...fast, socket: refused.open })
      .translate({ samples: second, sourceLang: "et", target: "en" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(1008);
    expect((error as SessionError).message).toContain("API key not valid");

    const silent = new Server(() => {});
    await expect(
      new GeminiLiveEngine({ ...fast, socket: silent.open, setupTimeoutMs: 30 }).translate({ samples: second, sourceLang: "et", target: "en" }),
    ).rejects.toThrow(/no setupComplete/);
  });

  it("names a glossary run as a different variant, and never puts the key in what it writes down", () => {
    const plain = new GeminiLiveEngine({ apiKey: "secret-key", model: MODEL });
    const withGlossary = new GeminiLiveEngine({ apiKey: "secret-key", model: MODEL, glossary: "Paulus = Paul" });
    expect(plain.variant).toBe("gemini-4-live-translate");
    expect(withGlossary.variant).toMatch(/^gemini-4-live-translate\+glossary-[0-9a-f]{6}$/);
    expect(JSON.stringify(withGlossary.describe())).not.toContain("secret-key");
    // A minute of speech in and out, plus the six seconds of silence sent while the model finishes.
    expect(plain.estimateUsd(60)).toBeCloseTo((25 * (66 * 3.5 + 60 * 21)) / 1e6);
    expect(plain.sessionSeconds(60)).toBe(67);
  });
});
