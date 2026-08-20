/// One selectable language. `code` is the value sent to the API; `name` is
/// what the operator sees.
///
/// All that is left of this file. It also held OUTPUT_LANGUAGES — the 13 targets
/// gpt-realtime-translate could speak — and `outputName` for rendering them.
/// Both went with the OpenAI engine on 2026-08-20; the languages this console
/// speaks now live in GEMINI_TARGETS (lib/geminiLive.ts), which is a superset of
/// those 13 plus the ones that actually matter here: Estonian and Ukrainian, the
/// reason the OpenAI engine could never serve this church's main feed.
export interface Language {
  code: string;
  name: string;
}
