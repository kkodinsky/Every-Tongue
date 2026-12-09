/// Gemini Live translate models this console will open a session on.
///
/// One list, read by Settings and by the own-key setup message.
/// `/api/gemini-token` cannot import it (each api/ file deploys as an
/// unbundled function), so it keeps a copy: adding a model is one entry here
/// and the same id in GEMINI_LIVE_MODEL_IDS there; a test fails if they differ. Anything not on the list is ignored:
/// the session stays on the default, and the token endpoint never forwards an
/// arbitrary string into `liveConnectConstraints`.
///
/// The default is Gemini 4 (2026-12-06). Nothing saved still means
/// this id. An explicit saved 3.5 stays 3.5.
/// Confirmed against Google's Gemini API docs on 2026-12-06, and the same id
/// draft PR #81 uses:
/// - `gemini-4-live-translate` — stable Live translate. Google's model page
///   says replacing the 3.5 id is the only change; the `translationConfig`
///   setup is the same. Whether it accepts `contextWindowCompression` is not
///   confirmed; a 1007 still drops that one field and retries.
/// - `gemini-3.5-live-translate-preview` — the previous default, still selectable.
///
/// Ids are the Live API resource names (`models/…`), which is what the setup
/// message and `liveConnectConstraints` both take.

export const GEMINI_LIVE_MODELS = [
  { id: "models/gemini-3.5-live-translate-preview", label: "Gemini 3.5 Live Translate" },
  { id: "models/gemini-4-live-translate", label: "Gemini 4 Live Translate" },
] as const;

export type GeminiLiveModelId = (typeof GEMINI_LIVE_MODELS)[number]["id"];

export const GEMINI_LIVE_MODEL_DEFAULT: GeminiLiveModelId = "models/gemini-4-live-translate";

const ALLOWED = new Set<string>(GEMINI_LIVE_MODELS.map((model) => model.id));

/// The allowlisted resource name for `raw`, or null.
///
/// Accepts the resource name or the bare model id (`gemini-4-live-translate`).
/// Anything else — blank, unknown, or a string that merely starts with a real
/// id — is null. This never returns a trimmed copy of an arbitrary string.
export function allowlistedGeminiLiveModel(raw: string | null | undefined): GeminiLiveModelId | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const id = trimmed.startsWith("models/") ? trimmed : `models/${trimmed}`;
  return ALLOWED.has(id) ? (id as GeminiLiveModelId) : null;
}

/// `raw` when it is on the allowlist, otherwise `fallback` (Gemini 4 when omitted).
export function resolveGeminiLiveModel(
  raw: string | null | undefined,
  fallback: GeminiLiveModelId = GEMINI_LIVE_MODEL_DEFAULT,
): GeminiLiveModelId {
  return allowlistedGeminiLiveModel(raw) ?? fallback;
}
