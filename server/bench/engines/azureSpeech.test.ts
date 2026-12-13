import { describe, expect, it } from "vitest";
import { AzureSpeechEngine, type RecognizerLike, type SpeechSdkLike } from "./azureSpeech";
import { SessionError } from "./engine";

interface Script {
  /// Called with each piece of audio written; `say` emits a finished sentence.
  onWrite?: (state: FakeState, bytes: number) => void;
  failStart?: string;
}

interface FakeState {
  writes: number[];
  closed: boolean;
  config: { speechRecognitionLanguage: string; targets: string[]; key: string; region: string };
  recognizer: RecognizerLike;
  say(text: string, translation: string): void;
  cancel(reason: number, details?: string): void;
}

function fakeSdk(script: Script = {}): { sdk: SpeechSdkLike; states: FakeState[] } {
  const states: FakeState[] = [];
  const sdk: SpeechSdkLike = {
    SpeechTranslationConfig: {
      fromSubscription(key, region) {
        const targets: string[] = [];
        return { key, region, targets, speechRecognitionLanguage: "", addTargetLanguage: (code: string) => void targets.push(code) } as any;
      },
    },
    AudioStreamFormat: { getWaveFormatPCM: (rate, bits, channels) => ({ rate, bits, channels }) },
    AudioInputStream: {
      createPushStream: () => {
        const stream = { state: null as FakeState | null, write(data: ArrayBuffer) { this.state!.writes.push(data.byteLength); script.onWrite?.(this.state!, data.byteLength); }, close() { this.state!.closed = true; } };
        return stream;
      },
    },
    AudioConfig: { fromStreamInput: (stream) => stream },
    ResultReason: { TranslatedSpeech: 6 },
    CancellationReason: { Error: 0 },
    TranslationRecognizer: class {
      recognized: RecognizerLike["recognized"];
      canceled: RecognizerLike["canceled"];
      sessionStopped: RecognizerLike["sessionStopped"];
      constructor(config: any, stream: any) {
        const self = this as unknown as RecognizerLike;
        const state: FakeState = {
          writes: [],
          closed: false,
          config,
          recognizer: self,
          say: (text, translation) =>
            setTimeout(() => self.recognized?.(self, { result: { reason: 6, text, translations: { get: (code) => (code === config.targets[0] ? translation : undefined) } } }), 0),
          cancel: (reason, errorDetails) => setTimeout(() => self.canceled?.(self, { reason, errorDetails }), 0),
        };
        stream.state = state;
        states.push(state);
      }
      startContinuousRecognitionAsync(done?: () => void, failed?: (error: string) => void) {
        setTimeout(() => (script.failStart ? failed?.(script.failStart) : done?.()), 0);
      }
      stopContinuousRecognitionAsync() {
        setTimeout(() => this.sessionStopped?.(this, {}), 0);
      }
      close() {}
    } as unknown as SpeechSdkLike["TranslationRecognizer"],
  };
  return { sdk, states };
}

const second = new Float32Array(16000).fill(0.1);
const fast = { key: "test-key", region: "northeurope", realtimeFactor: 100, drainQuietMs: 40, drainMaxMs: 200, setupTimeoutMs: 200, stopTimeoutMs: 200 };

describe("AzureSpeechEngine", () => {
  it("names the source locale and the target, streams the recording and joins the sentences", async () => {
    const { sdk, states } = fakeSdk({
      onWrite: (state) => {
        if (state.writes.length === 3) state.say("Tere hommikust.", "Good morning.");
        if (state.writes.length === 8) state.say("Kuidas läheb?", "How are you?");
      },
    });
    const result = await new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "et", target: "en" });
    const state = states[0]!;
    expect(state.config.speechRecognitionLanguage).toBe("et-EE");
    expect(state.config.targets).toEqual(["en"]);
    expect(state.config.region).toBe("northeurope");
    // One second in 100 ms pieces of 16 kHz PCM16, then silence until it is quiet.
    expect(state.writes.slice(0, 10)).toEqual(new Array(10).fill(3200));
    expect(state.writes.length).toBeGreaterThan(10);
    expect(state.closed).toBe(true);

    expect(result.inputText).toBe("Tere hommikust. Kuidas läheb?");
    expect(result.outputText).toBe("Good morning. How are you?");
    expect(result.outputPcm.length).toBe(0);
    expect(result.timing.audio).toEqual([]);
    expect(result.timing.text.reduce((sum, mark) => sum + mark.chars, 0)).toBe(result.outputText.length);
    expect(result.timing.closes).toEqual([]);
  });

  it("fails the session when recognition cannot start", async () => {
    const { sdk } = fakeSdk({ failStart: "401 Unauthorized" });
    const attempt = new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "et", target: "en" });
    await expect(attempt).rejects.toBeInstanceOf(SessionError);
    await expect(attempt).rejects.toThrow(/401 Unauthorized/);
  });

  it("fails the session when the service cancels with an error before translating anything", async () => {
    const { sdk } = fakeSdk({ onWrite: (state) => state.writes.length === 1 && state.cancel(0, "quota exceeded") });
    await expect(new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "et", target: "en" })).rejects.toThrow(/quota exceeded/);
  });

  it("keeps what was translated before an error and writes the error down", async () => {
    const { sdk } = fakeSdk({
      onWrite: (state) => {
        if (state.writes.length === 2) state.say("Tere.", "Hello.");
        if (state.writes.length === 6) state.cancel(0, "connection lost");
      },
    });
    const result = await new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "et", target: "en" });
    expect(result.outputText).toBe("Hello.");
    expect(result.timing.closes[0]).toContain("connection lost");
  });

  it("does not treat the end of the stream as an error", async () => {
    let cancelled = 0;
    const { sdk, states } = fakeSdk({ onWrite: (state) => state.writes.length === 2 && state.cancel(1) });
    const engine = new AzureSpeechEngine({ ...fast, sdk });
    const pending = engine.translate({ samples: second, sourceLang: "et", target: "en" });
    await new Promise((r) => setTimeout(r, 5));
    const delivered = states[0]!.recognizer.canceled!;
    states[0]!.recognizer.canceled = (sender, event) => (cancelled++, delivered(sender, event));
    states[0]!.cancel(1);
    const result = await pending;
    expect(cancelled).toBe(1);
    expect(result.timing.closes).toEqual([]);
    // It went on sending the whole recording afterwards.
    expect(states[0]!.writes.length).toBeGreaterThanOrEqual(10);
  });

  it("fails loudly when the translation comes back under another code", async () => {
    const { sdk } = fakeSdk({
      onWrite: (state) => {
        if (state.writes.length !== 2) return;
        const self = state.recognizer;
        setTimeout(() => self.recognized?.(self, { result: { reason: 6, text: "Tere.", translations: { get: () => undefined } } }), 0);
      },
    });
    await expect(new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "et", target: "en" })).rejects.toThrow(/no translation came back under "en"/);
  });

  it("asks for Chinese under the code Azure uses", async () => {
    const { sdk, states } = fakeSdk({ onWrite: (state) => state.writes.length === 2 && state.say("Hello.", "你好。") });
    const result = await new AzureSpeechEngine({ ...fast, sdk }).translate({ samples: second, sourceLang: "en", target: "zh" });
    expect(states[0]!.config.targets).toEqual(["zh-Hans"]);
    expect(result.outputText).toBe("你好。");
  });

  it("gives up on a recognizer that never starts", async () => {
    const { sdk } = fakeSdk();
    (sdk.TranslationRecognizer as any).prototype.startContinuousRecognitionAsync = () => {};
    await expect(new AzureSpeechEngine({ ...fast, setupTimeoutMs: 30, sdk }).translate({ samples: second, sourceLang: "et", target: "en" })).rejects.toThrow(/did not start in 30 ms/);
  });

  it("offers the pairs it has a locale for", () => {
    const engine = new AzureSpeechEngine({ key: "k", region: "r" });
    expect(engine.supports("et", "uk")).toBe(true);
    expect(engine.supports("en", "et")).toBe(true);
    expect(engine.supports("xx", "en")).toBe(false);
    expect(engine.supports("constructor", "en")).toBe(false);
    expect(engine.describe().caveats).toHaveLength(4);
  });
});
