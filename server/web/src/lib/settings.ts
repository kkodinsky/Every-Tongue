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
  outputDevice: "outputDeviceId",
  defaultVolume: "defaultVolume",
  captionLineCount: "captionLineCount",
} as const;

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
}
