import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAudioChunk,
  buildGeminiSetup,
  composeSystemInstruction,
  defaultGeminiLiveModel,
  floatToPcm16Base64,
  GEMINI_LIVE_MODEL,
  geminiTargetName,
  geminiTokenWsUrl,
  geminiWsUrl,
  MAX_RECONNECT_ATTEMPTS,
  MAX_ROOM_LANGUAGES,
  parseGeminiMessage,
  pcm16Base64ToFloat,
  planReconnect,
  roomLanguagesInstruction,
} from "./geminiLive";
import { resolveGeminiLiveModel } from "./geminiModels";

describe("buildGeminiSetup", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends Gemini 4 when nothing has chosen a model", () => {
    const setup = buildGeminiSetup("ru") as { setup: { model: string } };
    expect(setup.setup.model).toBe("models/gemini-4-live-translate");
    expect(GEMINI_LIVE_MODEL).toBe("models/gemini-4-live-translate");
    expect(defaultGeminiLiveModel()).toBe("models/gemini-4-live-translate");
  });

  it("puts an explicit 3.5 choice in the setup message", () => {
    const selected = resolveGeminiLiveModel("models/gemini-3.5-live-translate-preview");
    const setup = buildGeminiSetup("ru", selected) as { setup: { model: string } };
    expect(setup.setup.model).toBe("models/gemini-3.5-live-translate-preview");
  });

  it("keeps Gemini 4 when the client default is unset or not on the allowlist", () => {
    vi.stubEnv("VITE_GEMINI_LIVE_MODEL", "");
    expect(defaultGeminiLiveModel()).toBe("models/gemini-4-live-translate");
    vi.stubEnv("VITE_GEMINI_LIVE_MODEL", "models/not-a-live-model");
    expect(defaultGeminiLiveModel()).toBe("models/gemini-4-live-translate");
    vi.stubEnv("VITE_GEMINI_LIVE_MODEL", "gemini-3.5-live-translate-preview");
    expect(defaultGeminiLiveModel()).toBe("models/gemini-3.5-live-translate-preview");
  });

  it("puts the transcription flags at the TOP level, not in generationConfig", () => {
    // The live socket closes 1007 when these sit inside generationConfig —
    // verified against the preview model 2026-07-31. This test pins the shape
    // so a well-meaning "tidy up" can't reintroduce the close.
    const setup = buildGeminiSetup("ru") as {
      setup: Record<string, unknown> & { generationConfig: Record<string, unknown> };
    };
    expect(setup.setup.inputAudioTranscription).toEqual({});
    expect(setup.setup.outputAudioTranscription).toEqual({});
    expect(setup.setup.generationConfig).not.toHaveProperty("inputAudioTranscription");
    expect(setup.setup.generationConfig).not.toHaveProperty("outputAudioTranscription");
  });

  it("carries the target language and keeps echo suppression on", () => {
    const setup = buildGeminiSetup("et") as {
      setup: { generationConfig: { translationConfig: Record<string, unknown> } };
    };
    expect(setup.setup.generationConfig.translationConfig).toEqual({
      targetLanguageCode: "et",
      echoTargetLanguage: false,
    });
  });

  it("sends the operator glossary as a systemInstruction, trimmed", () => {
    // Probed 2026-08-09: the preview accepts systemInstruction in setup
    // (unknown fields close 1007, so acceptance is meaningful).
    const setup = buildGeminiSetup("et", undefined, "  'healthy teaching' → 'terve õpetus'  ") as {
      setup: { systemInstruction: { parts: { text: string }[] } };
    };
    expect(setup.setup.systemInstruction).toEqual({
      parts: [{ text: "'healthy teaching' → 'terve õpetus'" }],
    });
  });

  it("omits systemInstruction entirely when there is no glossary — the baseline setup stays the field-verified shape", () => {
    for (const glossary of [null, "", "   "]) {
      const setup = buildGeminiSetup("et", undefined, glossary) as { setup: Record<string, unknown> };
      expect(setup.setup).not.toHaveProperty("systemInstruction");
    }
  });

  it("asks to lift the session cap only when told to", () => {
    // The whole point of the flag: the channel must be able to send the
    // EXACT field-verified baseline after the model refuses the field, or a
    // 1007 would repeat forever instead of self-correcting once.
    const off = buildGeminiSetup("et") as { setup: Record<string, unknown> };
    expect(off.setup).not.toHaveProperty("contextWindowCompression");

    const on = buildGeminiSetup("et", undefined, null, { liftSessionCap: true }) as {
      setup: Record<string, unknown>;
    };
    expect(on.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
  });

  it("changes nothing else when lifting the cap", () => {
    // A 1007 from this model names no field, so the ONLY safe reading of a
    // refusal is "the one thing we added". That inference holds only while
    // this is the single difference between the two messages.
    const baseline = buildGeminiSetup("et", undefined, "gloss") as { setup: Record<string, unknown> };
    const lifted = buildGeminiSetup("et", undefined, "gloss", { liftSessionCap: true }) as {
      setup: Record<string, unknown>;
    };
    const { contextWindowCompression, ...rest } = lifted.setup;
    expect(contextWindowCompression).toBeDefined();
    expect(rest).toEqual(baseline.setup);
  });

  it("injects room-language hints inside systemInstruction without adding extra setup fields", () => {
    const baseline = buildGeminiSetup("en") as { setup: Record<string, unknown> };
    const hinted = buildGeminiSetup("en", undefined, null, {
      roomLanguages: ["et", "ru"],
    }) as { setup: Record<string, unknown> & { systemInstruction: { parts: { text: string }[] } } };
    expect(hinted.setup.systemInstruction).toEqual({
      parts: [{ text: "Speakers usually speak Estonian or Russian, though another language may occasionally be spoken." }],
    });
    const { systemInstruction, ...rest } = hinted.setup;
    expect(systemInstruction).toBeDefined();
    expect(rest).toEqual(baseline.setup);

    for (const roomLanguages of [[], ["xx"], ["", "  "]]) {
      const setup = buildGeminiSetup("en", undefined, null, { roomLanguages }) as {
        setup: Record<string, unknown>;
      };
      expect(setup.setup).not.toHaveProperty("systemInstruction");
    }

    const lifted = buildGeminiSetup("en", undefined, "gloss", {
      liftSessionCap: true,
      roomLanguages: ["et"],
    }) as { setup: Record<string, unknown> };
    const unlifted = buildGeminiSetup("en", undefined, "gloss", {
      roomLanguages: ["et"],
    }) as { setup: Record<string, unknown> };
    const { contextWindowCompression, ...liftedRest } = lifted.setup;
    expect(contextWindowCompression).toBeDefined();
    expect(liftedRest).toEqual(unlifted.setup);
  });
});

describe("roomLanguagesInstruction", () => {
  it("returns null when empty, nullish, or containing only unknown codes", () => {
    expect(roomLanguagesInstruction(null)).toBeNull();
    expect(roomLanguagesInstruction(undefined)).toBeNull();
    expect(roomLanguagesInstruction([])).toBeNull();
    expect(roomLanguagesInstruction(["xx", "", "  "])).toBeNull();
  });

  it("formats one, two, and three languages naturally and without event-specific words", () => {
    expect(roomLanguagesInstruction(["et"])).toBe(
      "Speakers usually speak Estonian, though another language may occasionally be spoken.",
    );
    expect(roomLanguagesInstruction(["et", "ru"])).toBe(
      "Speakers usually speak Estonian or Russian, though another language may occasionally be spoken.",
    );
    expect(roomLanguagesInstruction(["et", "ru", "en"])).toBe(
      "Speakers usually speak Estonian, Russian, or English, though another language may occasionally be spoken.",
    );
  });

  it("dedupes, trims, skips unknown codes, and caps at MAX_ROOM_LANGUAGES", () => {
    expect(MAX_ROOM_LANGUAGES).toBe(3);
    expect(roomLanguagesInstruction([" et ", "xx", "et", "ru", "en", "de"])).toBe(
      "Speakers usually speak Estonian, Russian, or English, though another language may occasionally be spoken.",
    );
  });
});

describe("composeSystemInstruction", () => {
  it("sends the church's glossary, trimmed", () => {
    expect(composeSystemInstruction("  'healthy teaching' → 'terve õpetus'  ")).toBe(
      "'healthy teaching' → 'terve õpetus'",
    );
  });

  it("sends the room-language hint alone, or prepends it ahead of the glossary", () => {
    expect(composeSystemInstruction(null, ["et", "ru"])).toBe(
      "Speakers usually speak Estonian or Russian, though another language may occasionally be spoken.",
    );
    expect(composeSystemInstruction("  'grace' → 'arm'  ", ["et"])).toBe(
      "Speakers usually speak Estonian, though another language may occasionally be spoken.\n\n'grace' → 'arm'",
    );
  });

  it("is null without a glossary or known room languages, so the baseline setup carries no instruction", () => {
    for (const glossary of [null, "", "   "]) {
      expect(composeSystemInstruction(glossary)).toBeNull();
      expect(composeSystemInstruction(glossary, ["xx"])).toBeNull();
    }
  });
});

describe("parseGeminiMessage", () => {
  it("recognizes setupComplete", () => {
    expect(parseGeminiMessage({ setupComplete: {} })).toEqual([{ kind: "setupComplete" }]);
  });

  it("extracts several events from one serverContent message", () => {
    const events = parseGeminiMessage({
      serverContent: {
        outputTranscription: { text: "hello " },
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] },
      },
    });
    expect(events).toEqual([
      { kind: "outputDelta", text: "hello " },
      { kind: "audio", base64: "AAAA" },
    ]);
  });

  it("extracts input transcription deltas", () => {
    expect(
      parseGeminiMessage({ serverContent: { inputTranscription: { text: "tere" } } }),
    ).toEqual([{ kind: "inputDelta", text: "tere" }]);
  });

  it("ignores unknown shapes without throwing (preview protocol adds fields)", () => {
    expect(parseGeminiMessage({ sessionResumptionUpdate: {} })).toEqual([{ kind: "ignored" }]);
    expect(parseGeminiMessage({ serverContent: { turnComplete: true } })).toEqual([
      { kind: "ignored" },
    ]);
    expect(parseGeminiMessage(null)).toEqual([{ kind: "ignored" }]);
    expect(parseGeminiMessage("garbage")).toEqual([{ kind: "ignored" }]);
  });

  it("ignores parts without inline data and non-string transcription text", () => {
    const events = parseGeminiMessage({
      serverContent: {
        inputTranscription: { text: 42 },
        modelTurn: { parts: [{ text: "thought" }, {}] },
      },
    });
    expect(events).toEqual([{ kind: "ignored" }]);
  });
});

describe("PCM16 conversion", () => {
  it("round-trips samples within quantization error", () => {
    const input = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
    const output = pcm16Base64ToFloat(floatToPcm16Base64(input));
    expect(output.length).toBe(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(Math.abs(output[i]! - input[i]!)).toBeLessThan(1 / 0x7fff + 1e-6);
    }
  });

  it("clamps out-of-range samples instead of wrapping", () => {
    const out = pcm16Base64ToFloat(floatToPcm16Base64(new Float32Array([2, -2])));
    expect(out[0]).toBeCloseTo(1, 4);
    expect(out[1]).toBeCloseTo(-1, 4);
  });

  it("audio chunk message carries the 16k PCM mime type", () => {
    const chunk = buildAudioChunk("QUJD") as {
      realtimeInput: { audio: { data: string; mimeType: string } };
    };
    expect(chunk.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(chunk.realtimeInput.audio.data).toBe("QUJD");
  });
});

describe("geminiWsUrl", () => {
  it("sends the church's API key to the regular endpoint with key=", () => {
    const url = geminiWsUrl("AIzaTest");
    expect(url).toContain("GenerativeService.BidiGenerateContent?");
    expect(url).toContain("key=AIzaTest");
    expect(url).not.toContain("access_token=");
  });

  // The Constrained endpoint took ephemeral tokens, and the regular one closes
  // 1008 "Method doesn't allow unregistered callers" when handed one
  // (field-verified 2026-08-02 — this exact mispairing shipped and broke a
  // remote operator's session). Ephemeral tokens are gone with the server key,
  // so nothing should be routed there any more.
  it("routes an included-time token only to the Constrained endpoint", () => {
    const url = geminiTokenWsUrl("auth_tokens/abc");
    expect(url).toContain("BidiGenerateContentConstrained?access_token=auth_tokens%2Fabc");
    expect(url).not.toContain("key=");
  });

  it("never routes a key to the Constrained endpoint", () => {
    expect(geminiWsUrl("AIzaTest")).not.toContain("Constrained");
  });

  it("escapes a key that is not URL-safe", () => {
    expect(geminiWsUrl("a/b+c")).toContain("key=a%2Fb%2Bc");
  });
});

describe("geminiTargetName", () => {
  it("names the languages no other live engine can speak", () => {
    expect(geminiTargetName("et")).toBe("Estonian");
    expect(geminiTargetName("uk")).toBe("Ukrainian");
  });
  it("falls back to the code for unknown languages", () => {
    expect(geminiTargetName("xx")).toBe("xx");
  });
});

describe("planReconnect", () => {
  it("retries the first drop with no delay at all", () => {
    // The overwhelmingly common drop is the Live API hanging up on its own
    // session-duration cap — observed at the 2026-08-13 conference as a 1008
    // every ~10 minutes. That is expected, not a fault, so the room's audio
    // gets the shortest hole we can give it.
    expect(planReconnect(0)).toEqual({ kind: "retry", attempt: 1, delayMs: 0 });
  });

  it("steps back when retries keep failing, so a bad key can't spin", () => {
    expect(planReconnect(1).kind).toBe("retry");
    const delays = [1, 2, 3, 4].map((n) => {
      const plan = planReconnect(n);
      return plan.kind === "retry" ? plan.delayMs : -1;
    });
    expect(delays).toEqual([1_000, 3_000, 8_000, 15_000]);
  });

  it("holds at the last rung rather than growing without bound", () => {
    const plan = planReconnect(MAX_RECONNECT_ATTEMPTS - 1);
    expect(plan).toEqual({
      kind: "retry",
      attempt: MAX_RECONNECT_ATTEMPTS,
      delayMs: 15_000,
    });
  });

  it("gives up once the ceiling is reached, so the booth learns it is broken", () => {
    expect(planReconnect(MAX_RECONNECT_ATTEMPTS)).toEqual({ kind: "giveUp" });
    expect(planReconnect(MAX_RECONNECT_ATTEMPTS + 5)).toEqual({ kind: "giveUp" });
  });
});

describe("parseGeminiMessage goAway", () => {
  it("surfaces the server's notice that the session is ending", () => {
    expect(parseGeminiMessage({ goAway: { timeLeft: "30s" } })).toEqual([
      { kind: "goAway", timeLeft: "30s" },
    ]);
    expect(parseGeminiMessage({ goAway: {} })).toEqual([{ kind: "goAway", timeLeft: null }]);
  });
});
