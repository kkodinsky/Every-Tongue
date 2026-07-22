/// The three console screens and the tiny rules for moving between them.
/// Pure so the first-run guard is unit-tested rather than discovered live.
export type ScreenId = "live" | "settings" | "diagnostics";

/// Where the app opens: Settings on first run (no operator token yet), so the
/// operator is guided straight to the one thing they must do before anything
/// else works; Live once they're set up.
export function initialScreen(hasToken: boolean): ScreenId {
  return hasToken ? "live" : "settings";
}

/// Guard applied to every navigation: without a token, all roads lead to
/// Settings (Live and Diagnostics are useless until the token is entered).
export function resolveScreen(requested: ScreenId, hasToken: boolean): ScreenId {
  return hasToken ? requested : "settings";
}
