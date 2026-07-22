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
} as const;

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
}
