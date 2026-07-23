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
  voiceId: "elevenVoiceId",
} as const;

/// Which translation engine to run. "openai" = the direct realtime speech-to-
/// speech (adaptive voice, may gender-flip); "cascade" = OpenAI transcribe +
/// translate → ElevenLabs one fixed voice (chunked, no flipping).
export type Engine = "openai" | "cascade";

const clampVolume = (value: number) => Math.max(0, Math.min(value, 1));
const clampLineCount = (value: number) => Math.max(1, Math.min(Math.round(value), 20));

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

  /// Translation engine. Defaults to the original OpenAI realtime path.
  get engine(): Engine {
    return this.storage.getItem(KEYS.engine) === "cascade" ? "cascade" : "openai";
  }
  set engine(value: Engine) {
    this.storage.setItem(KEYS.engine, value);
  }

  /// Chosen ElevenLabs voice id for the cascade engine (null = server default).
  get voiceId(): string | null {
    return this.storage.getItem(KEYS.voiceId);
  }
  set voiceId(id: string | null) {
    if (id === null) this.storage.removeItem(KEYS.voiceId);
    else this.storage.setItem(KEYS.voiceId, id);
  }
}
