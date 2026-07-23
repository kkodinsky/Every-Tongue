/// Azure Speech translation targets (with a fixed neural voice each) and the
/// source languages the church actually speaks. Azure's real value here is the
/// outputs OpenAI can't do — Ukrainian and the Nordic languages.
export interface AzureTarget {
  code: string;
  name: string;
  voice: string;
}

export const AZURE_TARGETS: readonly AzureTarget[] = [
  { code: "en", name: "English", voice: "en-US-JennyNeural" },
  { code: "uk", name: "Ukrainian", voice: "uk-UA-PolinaNeural" },
  { code: "sv", name: "Swedish", voice: "sv-SE-SofieNeural" },
  { code: "nb", name: "Norwegian", voice: "nb-NO-PernilleNeural" },
  { code: "da", name: "Danish", voice: "da-DK-ChristelNeural" },
  { code: "fi", name: "Finnish", voice: "fi-FI-SelmaNeural" },
  { code: "ru", name: "Russian", voice: "ru-RU-SvetlanaNeural" },
  { code: "de", name: "German", voice: "de-DE-KatjaNeural" },
];

/// Source languages (Azure needs the source locale for speech translation).
export const AZURE_SOURCES: readonly { code: string; name: string }[] = [
  { code: "et-EE", name: "Estonian" },
  { code: "ru-RU", name: "Russian" },
  { code: "uk-UA", name: "Ukrainian" },
  { code: "en-US", name: "English" },
];

export function azureVoiceFor(targetCode: string): string {
  return AZURE_TARGETS.find((t) => t.code === targetCode)?.voice ?? "en-US-JennyNeural";
}

export function azureTargetName(code: string): string {
  return AZURE_TARGETS.find((t) => t.code === code)?.name ?? code;
}
