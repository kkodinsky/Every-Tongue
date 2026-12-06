/// Gemini Live translate models this console will open a session on.
///
/// One list, read by Settings, by the own-key setup message, and by
/// `/api/gemini-token` (which imports this file from outside `api/`, because a
/// helper inside `api/` is deployed as its own function and breaks the bundle).
/// Adding a model is one entry here. Anything not on the list is ignored:
/// the session stays on the default, and the token endpoint never forwards an
/// arbitrary string into `liveConnectConstraints`.
///
/// The default is the preview this deployment has run since 2026-07-31.
/// Confirmed against Google's Gemini API docs on 2026-12-06:
/// - `gemini-3.5-live-translate-preview` — the preview Live translate model.
/// - `gemini-4-live-translate` — the stable Live translate model. Google's
///   model page says to replace the 3.5 id with this one and that no other
///   code changes are required; it uses the same `translationConfig` setup.
///
/// Ids are the Live API resource names (`models/…`), which is what the setup
/// message and `liveConnectConstraints` both take.

export const GEMINI_LIVE_MODELS = [
  { id: "models/gemini-3.5-live-translate-preview", label: "Gemini 3.5 Live Translate" },
  { id: "models/gemini-4-live-translate", label: "Gemini 4 Live Translate" },
] as const;

export type GeminiLiveModelId = (typeof GEMINI_LIVE_MODELS)[number]["id"];

export const GEMINI_LIVE_MODEL_DEFAULT: GeminiLiveModelId = "models/gemini-3.5-live-translate-preview";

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

/// `raw` when it is on the allowlist, otherwise `fallback` (3.5 when omitted).
export function resolveGeminiLiveModel(
  raw: string | null | undefined,
  fallback: GeminiLiveModelId = GEMINI_LIVE_MODEL_DEFAULT,
): GeminiLiveModelId {
  return allowlistedGeminiLiveModel(raw) ?? fallback;
}
