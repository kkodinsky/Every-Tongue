/// Azure Speech translation targets, each with its selectable neural voices
/// (male + female). Azure's value here is a FIXED voice the operator picks — so
/// it never changes mid-service the way the adaptive models do. These are the
/// outputs OpenAI can't produce (Ukrainian, Nordic).
export interface AzureVoice {
  id: string; // full neural voice name, e.g. "uk-UA-PolinaNeural"
  label: string; // e.g. "Polina (Female)"
}

export interface AzureTarget {
  code: string;
  name: string;
  voices: readonly AzureVoice[];
}

export const AZURE_TARGETS: readonly AzureTarget[] = [
  {
    code: "en",
    name: "English",
    voices: [
      // Dragon HD are Azure's newest/most natural voices (verified available
      // on this resource 2026-07-23); the classic pair is kept as a fallback.
      { id: "en-US-Ava:DragonHDLatestNeural", label: "Ava HD (Female)" },
      { id: "en-US-Andrew:DragonHDLatestNeural", label: "Andrew HD (Male)" },
      { id: "en-US-JennyNeural", label: "Jenny (Female)" },
      { id: "en-US-GuyNeural", label: "Guy (Male)" },
    ],
  },
  {
    code: "et",
    name: "Estonian",
    voices: [
      { id: "et-EE-AnuNeural", label: "Anu (Female)" },
      { id: "et-EE-KertNeural", label: "Kert (Male)" },
    ],
  },
  {
    code: "uk",
    name: "Ukrainian",
    voices: [
      { id: "uk-UA-PolinaNeural", label: "Polina (Female)" },
      { id: "uk-UA-OstapNeural", label: "Ostap (Male)" },
    ],
  },
  {
    code: "lv",
    name: "Latvian",
    voices: [
      { id: "lv-LV-EveritaNeural", label: "Everita (Female)" },
      { id: "lv-LV-NilsNeural", label: "Nils (Male)" },
    ],
  },
  {
    code: "lt",
    name: "Lithuanian",
    voices: [
      { id: "lt-LT-OnaNeural", label: "Ona (Female)" },
      { id: "lt-LT-LeonasNeural", label: "Leonas (Male)" },
    ],
  },
  {
    code: "sv",
    name: "Swedish",
    voices: [
      { id: "sv-SE-SofieNeural", label: "Sofie (Female)" },
      { id: "sv-SE-MattiasNeural", label: "Mattias (Male)" },
    ],
  },
  {
    code: "nb",
    name: "Norwegian",
    voices: [
      { id: "nb-NO-PernilleNeural", label: "Pernille (Female)" },
      { id: "nb-NO-FinnNeural", label: "Finn (Male)" },
    ],
  },
  {
    code: "da",
    name: "Danish",
    voices: [
      { id: "da-DK-ChristelNeural", label: "Christel (Female)" },
      { id: "da-DK-JeppeNeural", label: "Jeppe (Male)" },
    ],
  },
  {
    code: "fi",
    name: "Finnish",
    voices: [
      { id: "fi-FI-SelmaNeural", label: "Selma (Female)" },
      { id: "fi-FI-HarriNeural", label: "Harri (Male)" },
    ],
  },
  {
    code: "ru",
    name: "Russian",
    voices: [
      { id: "ru-RU-SvetlanaNeural", label: "Svetlana (Female)" },
      { id: "ru-RU-DmitryNeural", label: "Dmitry (Male)" },
      { id: "ru-RU-DariyaNeural", label: "Dariya (Female)" },
    ],
  },
  {
    code: "de",
    name: "German",
    voices: [
      { id: "de-DE-KatjaNeural", label: "Katja (Female)" },
      { id: "de-DE-ConradNeural", label: "Conrad (Male)" },
    ],
  },
];

/// Source languages (Azure needs the source locale for speech translation).
export const AZURE_SOURCES: readonly { code: string; name: string }[] = [
  { code: "et-EE", name: "Estonian" },
  { code: "ru-RU", name: "Russian" },
  { code: "uk-UA", name: "Ukrainian" },
  { code: "en-US", name: "English" },
  { code: "lv-LV", name: "Latvian" },
  { code: "lt-LT", name: "Lithuanian" },
];

export function azureVoicesFor(targetCode: string): readonly AzureVoice[] {
  return AZURE_TARGETS.find((t) => t.code === targetCode)?.voices ?? [];
}

/// The voice to actually use: the operator's saved pick if it's valid for the
/// current target language, otherwise that language's default (first) voice.
export function resolveAzureVoice(targetCode: string, savedVoiceId: string | null): string {
  const voices = azureVoicesFor(targetCode);
  if (savedVoiceId && voices.some((v) => v.id === savedVoiceId)) return savedVoiceId;
  return voices[0]?.id ?? "en-US-JennyNeural";
}

export function azureTargetName(code: string): string {
  return AZURE_TARGETS.find((t) => t.code === code)?.name ?? code;
}

/// Human name for a source locale — the status band says "Estonian", never
/// "et-EE"; locale codes are configuration, not operating language.
export function azureSourceName(code: string): string {
  return AZURE_SOURCES.find((s) => s.code === code)?.name ?? code;
}
