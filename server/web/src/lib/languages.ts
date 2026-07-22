/// One selectable language. `code` is the value sent to the API; `name` is
/// what the operator sees. Port of Sources/Translation/Language.swift.
export interface Language {
  code: string;
  name: string;
}

/// The 13 target languages gpt-realtime-translate can speak
/// (docs verified 2026-07-19). English first — the common case here.
export const OUTPUT_LANGUAGES: readonly Language[] = [
  { code: "en", name: "English" },
  { code: "es", name: "Spanish" },
  { code: "pt", name: "Portuguese" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "it", name: "Italian" },
  { code: "ru", name: "Russian" },
  { code: "zh", name: "Chinese" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "hi", name: "Hindi" },
  { code: "id", name: "Indonesian" },
  { code: "vi", name: "Vietnamese" },
];

/// Display name for a stored output code, falling back to the code itself.
export function outputName(code: string): string {
  return OUTPUT_LANGUAGES.find((l) => l.code === code)?.name ?? code;
}
