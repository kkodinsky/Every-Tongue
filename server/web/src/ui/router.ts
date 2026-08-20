/// The console screens and the tiny rules for moving between them.
/// Pure so the first-run guard is unit-tested rather than discovered live.
export type ScreenId = "live" | "setup" | "settings";

/// Where the app opens: Setup when the console has no credential yet, so a
/// volunteer who has never seen this lands on the list of what it needs rather
/// than on a control surface that cannot do anything. Live once it can run.
///
/// The gate is having a credential, which since 2026-08-19 means one thing: a
/// selected API key. It is deliberately not "signed in" — a church running on
/// its own key owes us nothing, and must be able to carry a service on a
/// Sunday when our servers are down.
export function initialScreen(canOperate: boolean): ScreenId {
  return canOperate ? "live" : "setup";
}

/// Guard applied to every navigation. Only Live is gated: it is useless until
/// the console can reach a translator, and an operator standing in front of an
/// armed transport that cannot arm has been told a lie.
///
/// Settings is never gated, and that is not a detail — it is where the key is
/// entered, so locking it behind having a credential would leave a new church
/// with no way to acquire one. Setup is never gated either; it is the screen
/// that explains the lock.
export function resolveScreen(requested: ScreenId, canOperate: boolean): ScreenId {
  return requested === "live" && !canOperate ? "setup" : requested;
}
