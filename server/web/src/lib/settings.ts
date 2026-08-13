import { GATE_FLOOR_MAX_DB, GATE_FLOOR_MIN_DB } from "./noiseGate";

/// Persisted operator setup: bearer token, device choices, target language.
/// A church runs the same configuration most weeks, so remembering the last
/// choice saves fiddling before a service. Backed by localStorage in the app;
/// tests inject a fake. (Successor to Sources/Translation/LanguageSelection.swift's
/// LanguageStore, widened to the console's whole setup.)
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const KEYS = {
  token: "operatorToken",
  targetLanguage: "targetLanguageCode",
  inputDevice: "inputDeviceId",
  inputChannel: "inputChannel",
  outputDevice: "outputDeviceId",
  defaultVolume: "defaultVolume",
  captionLineCount: "captionLineCount",
  engine: "translationEngine",
  azureSource: "azureSourceLanguage",
  azureVoice: "azureVoiceId",
  channelSlots: "channelSlots",
  inputFloorDb: "inputFloorDb",
  geminiKey: "geminiApiKey",
  geminiTarget: "geminiTargetLanguage",
  geminiGlossary: "geminiGlossary",
  geminiGlossaryName: "geminiGlossaryName",
  openaiKey: "openaiApiKey",
  listenersEnabled: "listenersEnabled",
} as const;

/// One simultaneous translation feed: a target language spoken by a fixed voice
/// onto a chosen output channel. The church runs two of these today (e.g.
/// English on Dante channel 1, Russian on channel 2). Slot 0 is always on;
/// slot 1 is opt-in, so the single-language setup keeps working unchanged.
export interface ChannelSlot {
  enabled: boolean;
  targetLanguage: string;
  voiceId: string | null;
  /// Encoded output channel: "device" | "m<n>" | "s<n>" (see outputChannels.ts).
  output: string;
}

export const SLOT_COUNT = 2;

function defaultSlots(): ChannelSlot[] {
  return [
    { enabled: true, targetLanguage: "en", voiceId: null, output: "device" },
    { enabled: false, targetLanguage: "ru", voiceId: null, output: "device" },
  ];
}

/// Translation engine. "openai" = realtime speech-to-speech, adaptive voice,
/// sounds like the speaker but can gender-flip, 13 outputs. "azure" = real-time
/// speech translation with a fixed neural voice and the only multichannel
/// engine. "gemini" = EXPERIMENTAL Gemini Live Translate preview, bring your
/// own API key — benchmarked worse than OpenAI (2026-07-31), kept so
/// re-testing the preview model stays a dropdown click.
export type Engine = "openai" | "azure" | "gemini";

const clampVolume = (value: number) => Math.max(0, Math.min(value, 1));
const clampLineCount = (value: number) => Math.max(1, Math.min(Math.round(value), 20));
const clampFloor = (value: number) =>
  Math.max(GATE_FLOOR_MIN_DB, Math.min(Math.round(value), GATE_FLOOR_MAX_DB));

export class Settings {
  constructor(private readonly storage: KeyValueStorage) {}

  get token(): string | null {
    return this.storage.getItem(KEYS.token);
  }
  set token(value: string | null) {
    if (value === null) this.storage.removeItem(KEYS.token);
    else this.storage.setItem(KEYS.token, value);
  }

  get targetLanguage(): string {
    return this.storage.getItem(KEYS.targetLanguage) ?? "en";
  }
  set targetLanguage(code: string) {
    this.storage.setItem(KEYS.targetLanguage, code);
  }

  /// Whether going live also opens a listener room for phones. Off by default
  /// and switched on deliberately: listener streaming is additive, but a church
  /// that has not set it up should never have a room quietly open during a
  /// service.
  get listenersEnabled(): boolean {
    return this.storage.getItem(KEYS.listenersEnabled) === "true";
  }
  set listenersEnabled(value: boolean) {
    if (value) this.storage.setItem(KEYS.listenersEnabled, "true");
    else this.storage.removeItem(KEYS.listenersEnabled);
  }

  get inputDeviceId(): string | null {
    return this.storage.getItem(KEYS.inputDevice);
  }
  set inputDeviceId(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.inputDevice);
    else this.storage.setItem(KEYS.inputDevice, id);
  }

  /// Which input channel of the interface carries the feed. null = use the
  /// device's default down-mix; 0-based index selects a single mono channel.
  get inputChannel(): number | null {
    const raw = this.storage.getItem(KEYS.inputChannel);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  set inputChannel(index: number | null) {
    if (index === null) this.storage.removeItem(KEYS.inputChannel);
    else this.storage.setItem(KEYS.inputChannel, String(index));
  }

  get outputDeviceId(): string | null {
    return this.storage.getItem(KEYS.outputDevice);
  }
  set outputDeviceId(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.outputDevice);
    else this.storage.setItem(KEYS.outputDevice, id);
  }

  /// Output volume the console opens at each service (0…1). Default full.
  get defaultVolume(): number {
    const raw = this.storage.getItem(KEYS.defaultVolume);
    if (raw === null) return 1;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampVolume(parsed) : 1;
  }
  set defaultVolume(value: number) {
    this.storage.setItem(KEYS.defaultVolume, String(clampVolume(value)));
  }

  /// How many caption lines to keep on screen (feeds CaptionBuffer). Default 6.
  get captionLineCount(): number {
    const raw = this.storage.getItem(KEYS.captionLineCount);
    if (raw === null) return 6;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampLineCount(parsed) : 6;
  }
  set captionLineCount(value: number) {
    this.storage.setItem(KEYS.captionLineCount, String(clampLineCount(value)));
  }

  /// Translation engine. Defaults to the original OpenAI realtime path;
  /// unknown stored values (e.g. a removed experimental engine) fall back to
  /// it too, so an old browser profile can never wedge the console.
  get engine(): Engine {
    const raw = this.storage.getItem(KEYS.engine);
    return raw === "azure" || raw === "gemini" ? raw : "openai";
  }
  set engine(value: Engine) {
    this.storage.setItem(KEYS.engine, value);
  }

  /// The operator's own Gemini API key. Stored in this browser exactly like
  /// the operator token; never sent to our server. When set it WINS over the
  /// server's key — bring-your-own-billing.
  get geminiKey(): string | null {
    return this.storage.getItem(KEYS.geminiKey);
  }
  set geminiKey(value: string | null) {
    if (value === null) this.storage.removeItem(KEYS.geminiKey);
    else this.storage.setItem(KEYS.geminiKey, value);
  }

  /// The operator's own OpenAI API key, same contract as geminiKey: browser-
  /// local, straight to OpenAI, and it wins over the server flow when set so
  /// usage lands on the operator's own account.
  get openaiKey(): string | null {
    return this.storage.getItem(KEYS.openaiKey);
  }
  set openaiKey(value: string | null) {
    if (value === null) this.storage.removeItem(KEYS.openaiKey);
    else this.storage.setItem(KEYS.openaiKey, value);
  }

  /// Target language for the experimental Gemini engine. Its own key, not
  /// `targetLanguage`: Gemini can output languages OpenAI can't (et, uk…),
  /// and switching engines must not corrupt the other engine's saved choice.
  get geminiTarget(): string {
    return this.storage.getItem(KEYS.geminiTarget) ?? "en";
  }
  set geminiTarget(code: string) {
    this.storage.setItem(KEYS.geminiTarget, code);
  }

  /// Operator-authored terminology guidance for the Gemini engine — religious
  /// register, name renderings, scripture-reference handling. Sent as the
  /// session's systemInstruction; null (default) sends the plain setup.
  get geminiGlossary(): string | null {
    const raw = this.storage.getItem(KEYS.geminiGlossary);
    return raw && raw.trim() ? raw : null;
  }
  set geminiGlossary(value: string | null) {
    if (value === null || !value.trim()) {
      this.storage.removeItem(KEYS.geminiGlossary);
      // A name without content is a lie in the UI ("glossary.md loaded" over
      // an empty instruction), so the two clear together.
      this.storage.removeItem(KEYS.geminiGlossaryName);
    } else {
      this.storage.setItem(KEYS.geminiGlossary, value);
    }
  }

  /// Filename the glossary was loaded from, for the Settings state line.
  get geminiGlossaryName(): string | null {
    return this.storage.getItem(KEYS.geminiGlossaryName);
  }
  set geminiGlossaryName(value: string | null) {
    if (value === null) this.storage.removeItem(KEYS.geminiGlossaryName);
    else this.storage.setItem(KEYS.geminiGlossaryName, value);
  }

  /// Source locale for the Azure engine (Azure needs it; default Estonian).
  get azureSource(): string {
    return this.storage.getItem(KEYS.azureSource) ?? "et-EE";
  }
  set azureSource(code: string) {
    this.storage.setItem(KEYS.azureSource, code);
  }

  /// Chosen Azure neural voice id (null = the target language's default voice).
  get azureVoice(): string | null {
    return this.storage.getItem(KEYS.azureVoice);
  }
  set azureVoice(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.azureVoice);
    else this.storage.setItem(KEYS.azureVoice, id);
  }

  /// Input gate floor in dBFS: capture below this level is silenced before it
  /// reaches the translation engine. null = gate off (the default — a gate the
  /// operator didn't ask for is a way to silently lose quiet speech).
  ///
  /// The slider's bottom position (GATE_FLOOR_MIN_DB) IS the Off position, so
  /// a floor at or below it normalizes to null on both read and write — a
  /// stored "-80" must never read back as an engaged gate the slider renders
  /// as Off.
  get inputFloorDb(): number | null {
    const raw = this.storage.getItem(KEYS.inputFloorDb);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    const clamped = clampFloor(parsed);
    return clamped <= GATE_FLOOR_MIN_DB ? null : clamped;
  }
  set inputFloorDb(value: number | null) {
    const clamped = value === null ? null : clampFloor(value);
    if (clamped === null || clamped <= GATE_FLOOR_MIN_DB) {
      this.storage.removeItem(KEYS.inputFloorDb);
    } else {
      this.storage.setItem(KEYS.inputFloorDb, String(clamped));
    }
  }

  /// The simultaneous translation feeds. Always returns exactly SLOT_COUNT
  /// slots with slot 0 forced enabled, so malformed/partial stored data can
  /// never leave the console with nothing to run.
  get channelSlots(): ChannelSlot[] {
    const raw = this.storage.getItem(KEYS.channelSlots);
    const slots = defaultSlots();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          parsed.slice(0, SLOT_COUNT).forEach((entry, i) => {
            if (typeof entry !== "object" || entry === null) return;
            const e = entry as Partial<ChannelSlot>;
            const slot = slots[i]!;
            if (typeof e.enabled === "boolean") slot.enabled = e.enabled;
            if (typeof e.targetLanguage === "string" && e.targetLanguage) {
              slot.targetLanguage = e.targetLanguage;
            }
            if (typeof e.voiceId === "string" || e.voiceId === null) slot.voiceId = e.voiceId;
            if (typeof e.output === "string" && e.output) slot.output = e.output;
          });
        }
      } catch {
        // Corrupt JSON → defaults.
      }
    }
    slots[0]!.enabled = true;
    return slots;
  }
  set channelSlots(slots: ChannelSlot[]) {
    const normalized = slots.slice(0, SLOT_COUNT);
    if (normalized[0]) normalized[0].enabled = true;
    this.storage.setItem(KEYS.channelSlots, JSON.stringify(normalized));
  }
}
