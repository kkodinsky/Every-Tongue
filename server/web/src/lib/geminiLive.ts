/// Pure pieces of the experimental Gemini Live Translate engine: the Live API
/// setup message, server-message parsing, and PCM16 conversion. Kept free of
/// WebSocket/AudioContext so the whole protocol surface is unit-testable —
/// the same worklet-as-tested-string philosophy as noiseGate.
///
/// Protocol verified against `gemini-3.5-live-translate-preview` on
/// 2026-07-31. The benchmark summary was removed from the tree.
/// `inputAudioTranscription` / `outputAudioTranscription` are TOP-LEVEL setup
/// fields — inside generationConfig the socket closes 1007. Audio in is
/// PCM16 @16 kHz; audio out is PCM16 @24 kHz.

import type { Language } from "./languages";
import {
  GEMINI_LIVE_MODEL_DEFAULT,
  resolveGeminiLiveModel,
  type GeminiLiveModelId,
} from "./geminiModels";

/// The model a session uses when nobody has chosen one and the deployment has
/// not named another allowlisted id. Gemini 4. `buildGeminiSetup` with no
/// model argument sends this. An explicit 3.5 still has to be passed in.
export const GEMINI_LIVE_MODEL = GEMINI_LIVE_MODEL_DEFAULT;

/// The console's default when Settings has no model saved. `VITE_GEMINI_LIVE_MODEL`
/// at build time, when that value is on the allowlist; otherwise Gemini 4. A
/// function so a test can stub the variable, same as `billingEnabled`.
export function defaultGeminiLiveModel(): GeminiLiveModelId {
  const raw = import.meta.env.VITE_GEMINI_LIVE_MODEL;
  return resolveGeminiLiveModel(typeof raw === "string" ? raw : undefined);
}

export const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/// Ephemeral tokens are only honoured on the Constrained variant — the
/// regular endpoint closes 1008 "Method doesn't allow unregistered callers"
/// when handed one (field-verified 2026-08-02; it shipped mispaired and broke
/// a remote operator's session).
export const GEMINI_WS_URL_CONSTRAINED =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

/// Pairs the credential with its endpoint. Only one pairing is left: the
/// console holds the church's own API key and connects to the regular endpoint
/// with `key=`.
///
/// The Constrained endpoint above goes with the OTHER credential: a one-session
/// token minted server-side from the deployment's own key (api/gemini-token.ts)
/// for an organization running on included time. Never mix the two: a token on
/// the regular endpoint fails at 1008 "Method doesn't allow unregistered
/// callers" in front of an audience, and a key on the Constrained one is a key
/// sent where it does not belong.
export function geminiWsUrl(apiKey: string): string {
  return `${GEMINI_WS_URL}?key=${encodeURIComponent(apiKey)}`;
}

export function geminiTokenWsUrl(token: string): string {
  return `${GEMINI_WS_URL_CONSTRAINED}?access_token=${encodeURIComponent(token)}`;
}

export const GEMINI_INPUT_RATE = 16000;
export const GEMINI_OUTPUT_RATE = 24000;

/// Every language this console can speak: Gemini 4 Live Translate's supported
/// list (76 languages since 2026-12-13), each one also a language the LISTENER
/// PAGE can write itself in (lib/listenerStrings.ts),
/// and that is the boundary on purpose — a translation delivered inside a page
/// the listener cannot read fails the one person the product exists for.
/// listenerStrings.test.ts holds the two sets together in both directions, so
/// neither can grow without the other.
///
/// It was a hand-curated 13 until 2026-08-30 — "the ones this congregation
/// plausibly runs". That curation was a guess about who walks through the door,
/// and it was wrong on the Sunday a Korean family visited: nobody had
/// configured Korean, so they followed the service in English. Since a phone can
/// now ask for a feed the operator never anticipated, the list of what the
/// console CAN speak stopped being a prediction and became a capability. The
/// first eight are still ordered by what this church actually runs, because that
/// is what the operator's slot pickers open on.
///
/// Widening this widens the operator's headset language pickers too, which is
/// the right consequence rather than a side effect: after this change the
/// console genuinely can put Korean on a Dante channel, and a picker that hid
/// what the machine can do would be lying to the person operating it.
export const GEMINI_TARGETS: readonly Language[] = [
  { code: "en", name: "English" },
  { code: "ru", name: "Russian" },
  { code: "uk", name: "Ukrainian" },
  { code: "et", name: "Estonian" },
  { code: "lv", name: "Latvian" },
  { code: "lt", name: "Lithuanian" },
  { code: "de", name: "German" },
  { code: "fi", name: "Finnish" },
  { code: "sv", name: "Swedish" },
  { code: "no", name: "Norwegian" },
  { code: "da", name: "Danish" },
  { code: "es", name: "Spanish" },
  { code: "fr", name: "French" },
  { code: "pt", name: "Portuguese" },
  { code: "it", name: "Italian" },
  { code: "zh", name: "Chinese" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "hi", name: "Hindi" },
  { code: "id", name: "Indonesian" },
  { code: "vi", name: "Vietnamese" },
  // Added 2026-12-13: the rest of Gemini 4 Live Translate's supported list,
  // alphabetical by English name. Chinese (Traditional) and Portuguese
  // (Portugal) are not separate entries yet: the listener page keys its text
  // by base language, so they would share zh and pt.
  { code: "af", name: "Afrikaans" },
  { code: "ak", name: "Akan" },
  { code: "sq", name: "Albanian" },
  { code: "am", name: "Amharic" },
  { code: "ar", name: "Arabic" },
  { code: "hy", name: "Armenian" },
  { code: "az", name: "Azerbaijani" },
  { code: "eu", name: "Basque" },
  { code: "be", name: "Belarusian" },
  { code: "bn", name: "Bengali" },
  { code: "bg", name: "Bulgarian" },
  { code: "my", name: "Burmese" },
  { code: "ca", name: "Catalan" },
  { code: "hr", name: "Croatian" },
  { code: "cs", name: "Czech" },
  { code: "nl", name: "Dutch" },
  { code: "fil", name: "Filipino" },
  { code: "gl", name: "Galician" },
  { code: "ka", name: "Georgian" },
  { code: "el", name: "Greek" },
  { code: "gu", name: "Gujarati" },
  { code: "ha", name: "Hausa" },
  { code: "he", name: "Hebrew" },
  { code: "hu", name: "Hungarian" },
  { code: "is", name: "Icelandic" },
  { code: "jv", name: "Javanese" },
  { code: "kn", name: "Kannada" },
  { code: "kk", name: "Kazakh" },
  { code: "km", name: "Khmer" },
  { code: "rw", name: "Kinyarwanda" },
  { code: "lo", name: "Lao" },
  { code: "mk", name: "Macedonian" },
  { code: "ms", name: "Malay" },
  { code: "ml", name: "Malayalam" },
  { code: "mr", name: "Marathi" },
  { code: "mn", name: "Mongolian" },
  { code: "ne", name: "Nepali" },
  { code: "fa", name: "Persian" },
  { code: "pl", name: "Polish" },
  { code: "pa", name: "Punjabi" },
  { code: "ro", name: "Romanian" },
  { code: "sr", name: "Serbian" },
  { code: "sd", name: "Sindhi" },
  { code: "si", name: "Sinhala" },
  { code: "sk", name: "Slovak" },
  { code: "sl", name: "Slovenian" },
  { code: "su", name: "Sundanese" },
  { code: "sw", name: "Swahili" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "th", name: "Thai" },
  { code: "tr", name: "Turkish" },
  { code: "ur", name: "Urdu" },
  { code: "uz", name: "Uzbek" },
  { code: "zu", name: "Zulu" },
];

export function geminiTargetName(code: string): string {
  return GEMINI_TARGETS.find((l) => l.code === code)?.name ?? code;
}

/// Whether this build's engine speaks `code`. The one place that question is
/// answered — the store asks it at Go Live and for on-demand requests, Settings
/// asks it to label a slot — so the gates cannot drift apart.
export function isGeminiTarget(code: string): boolean {
  return GEMINI_TARGETS.some((l) => l.code === code);
}

/// Maximum number of spoken-language hints an operator can list for a room.
export const MAX_ROOM_LANGUAGES = 3;

/// Soft spoken-language prior for the session's systemInstruction, or null when
/// no known languages are listed. Kept event-neutral (conferences, corporate
/// events, and churches share this console) and non-blocking so a guest speaker
/// in another language still translates.
export function roomLanguagesInstruction(
  roomLanguages: readonly string[] | null | undefined,
): string | null {
  if (!roomLanguages || roomLanguages.length === 0) return null;
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of roomLanguages) {
    const code = raw.trim();
    if (!code || seen.has(code) || !isGeminiTarget(code)) continue;
    seen.add(code);
    names.push(geminiTargetName(code));
    if (names.length >= MAX_ROOM_LANGUAGES) break;
  }
  if (names.length === 0) return null;
  const list =
    names.length === 1
      ? names[0]!
      : names.length === 2
        ? `${names[0]!} or ${names[1]!}`
        : `${names.slice(0, -1).join(", ")}, or ${names.at(-1)!}`;
  return `Speakers usually speak ${list}, though another language may occasionally be spoken.`;
}

/// The session's systemInstruction: an optional room-language hint, the
/// operator's glossary, or both — or null when neither is set, so the baseline
/// setup stays the exact field-verified shape.
///
/// The hint goes FIRST so a one-sentence source-language prior sits at the top
/// rather than buried beneath a long terminology table.
///
/// There used to be a second part, a prose note asking the model to skip what
/// a human interpreter in the room had already said, behind a Settings switch.
/// It was retired 2026-12-11 (Kyler's decision): the console cannot tell
/// whether the model obeyed it, and proper echo protection is planned instead.
/// `echoTargetLanguage: false` still asks for the same thing as a flag.
export function composeSystemInstruction(
  glossary: string | null,
  roomLanguages: readonly string[] = [],
): string | null {
  const hint = roomLanguagesInstruction(roomLanguages);
  const text = glossary?.trim() ?? "";
  const parts = [hint, text === "" ? null : text].filter((p): p is string => p !== null);
  return parts.length === 0 ? null : parts.join("\n\n");
}

/// The session setup message. `echoTargetLanguage: false` asks the model to
/// stay silent when the room is already speaking the target language (the
/// in-room interpreter case). Unreliable in preview — kept on anyway because
/// it is the behavior we want the day it works.
///
/// `glossary` (and optional `roomLanguages` hint) becomes a systemInstruction —
/// operator-authored terminology guidance (religious register, scripture-reference
/// handling) preceded by an optional soft spoken-language prior. Probed
/// 2026-08-09: the live-translate preview ACCEPTS systemInstruction in setup
/// (setupComplete arrives; unknown fields close 1007, so acceptance is
/// meaningful). Sent only when non-empty so the baseline setup stays the
/// field-verified shape.
/// `liftSessionCap` adds `contextWindowCompression`, which removes the session
/// duration limit that otherwise hangs the socket up every ~10 minutes (1008
/// "GoAway … session duration expired" — what killed the room's translation on
/// a clock at the 2026-08-13 conference).
///
/// It is OPTIONAL because this model has never been observed to accept it.
/// Unknown setup fields close the socket 1007, so if the preview rejects it,
/// asking would fail every session on connect instead of once every ten
/// minutes. The channel therefore asks ONCE, watches for a 1007 before
/// `setupComplete`, and permanently drops back to the field-verified baseline
/// if that happens — the request proves itself instead of needing a probe.
export function buildGeminiSetup(
  targetLanguageCode: string,
  model = GEMINI_LIVE_MODEL,
  glossary: string | null = null,
  {
    liftSessionCap = false,
    roomLanguages = [],
  }: { liftSessionCap?: boolean; roomLanguages?: readonly string[] } = {},
): object {
  const instruction = composeSystemInstruction(glossary, roomLanguages);
  return {
    setup: {
      model,
      generationConfig: {
        responseModalities: ["AUDIO"],
        translationConfig: { targetLanguageCode, echoTargetLanguage: false },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(instruction ? { systemInstruction: { parts: [{ text: instruction }] } } : {}),
      ...(liftSessionCap ? { contextWindowCompression: { slidingWindow: {} } } : {}),
    },
  };
}

/// One realtime audio chunk, ours → server.
export function buildAudioChunk(base64Pcm: string): object {
  return {
    realtimeInput: {
      audio: { data: base64Pcm, mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}` },
    },
  };
}

export type GeminiEvent =
  | { kind: "setupComplete" }
  /// The server's advance notice that it will close the socket — the session
  /// cap. `timeLeft` is its own duration string ("30s"), when it sends one.
  | { kind: "goAway"; timeLeft: string | null }
  | { kind: "inputDelta"; text: string }
  | { kind: "outputDelta"; text: string }
  | { kind: "audio"; base64: string }
  | { kind: "ignored" };

/// Flatten one server message into the events the channel reacts to. A single
/// message can carry several (transcription + audio parts), so this returns a
/// list. Unknown shapes are ignored, never fatal — the preview protocol adds
/// fields (usageMetadata, sessionResumptionUpdate) without notice.
export function parseGeminiMessage(raw: unknown): GeminiEvent[] {
  if (typeof raw !== "object" || raw === null) return [{ kind: "ignored" }];
  const msg = raw as Record<string, unknown>;
  if ("setupComplete" in msg) return [{ kind: "setupComplete" }];
  if ("goAway" in msg) {
    const away = msg.goAway as { timeLeft?: unknown } | null;
    return [{ kind: "goAway", timeLeft: typeof away?.timeLeft === "string" ? away.timeLeft : null }];
  }

  const sc = msg.serverContent;
  if (typeof sc !== "object" || sc === null) return [{ kind: "ignored" }];
  const content = sc as {
    inputTranscription?: { text?: unknown };
    outputTranscription?: { text?: unknown };
    modelTurn?: { parts?: unknown };
  };

  const events: GeminiEvent[] = [];
  if (typeof content.inputTranscription?.text === "string") {
    events.push({ kind: "inputDelta", text: content.inputTranscription.text });
  }
  if (typeof content.outputTranscription?.text === "string") {
    events.push({ kind: "outputDelta", text: content.outputTranscription.text });
  }
  const parts = Array.isArray(content.modelTurn?.parts) ? content.modelTurn.parts : [];
  for (const part of parts) {
    const inline = (part as { inlineData?: { data?: unknown } }).inlineData;
    if (typeof inline?.data === "string") events.push({ kind: "audio", base64: inline.data });
  }
  return events.length > 0 ? events : [{ kind: "ignored" }];
}

/// What to do about a socket that closed without us asking.
///
/// Pure so the ladder is testable without a WebSocket: the channel only wires
/// the verdict to a timer. See GeminiChannel.handleDrop for why a drop is
/// routine on this engine rather than a failure.
export type ReconnectPlan = { kind: "retry"; attempt: number; delayMs: number } | { kind: "giveUp" };

/// First rung is 0 ms: the common drop is the Live API's session-duration cap,
/// which is expected and wants the shortest possible hole in the room's audio.
/// Later rungs cover the case where this is really a bad key or a dead network.
export const RECONNECT_DELAYS_MS = [0, 1_000, 3_000, 8_000, 15_000] as const;
/// Enough to ride out a minutes-long outage; past this the booth needs to know
/// it is broken rather than watch it retry forever.
export const MAX_RECONNECT_ATTEMPTS = 12;
/// After the ladder is spent the feed reads FAILED, so the booth knows. It
/// keeps trying at this slower pace anyway: before, a feed stayed dead until
/// somebody clicked Go Live, and at an event nobody was watching that was the
/// rest of the event. The network usually comes back on its own.
export const STALLED_RETRY_MS = 30_000;

export function planReconnect(previousAttempts: number): ReconnectPlan {
  if (previousAttempts >= MAX_RECONNECT_ATTEMPTS) return { kind: "giveUp" };
  const attempt = previousAttempts + 1;
  const delayMs = RECONNECT_DELAYS_MS[Math.min(attempt - 1, RECONNECT_DELAYS_MS.length - 1)]!;
  return { kind: "retry", attempt, delayMs };
}

/// Float32 samples → base64 PCM16LE, the Live API's input encoding.
export function floatToPcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

/// Base64 PCM16LE @24 kHz → Float32 samples for AudioBuffer playback.
export function pcm16Base64ToFloat(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / (pcm[i]! < 0 ? 0x8000 : 0x7fff);
  return out;
}

/// Capture worklet, as a tested string (same pattern as noiseGate): posts
/// each 128-frame render quantum's mono samples to the main thread, which
/// batches them into ~250 ms chunks for the socket.
export const CAPTURE_WORKLET_SOURCE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCaptureProcessor);
`;
