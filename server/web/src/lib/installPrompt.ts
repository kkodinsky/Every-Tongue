/// First-visit mobile "Add to Home Screen" prompt state for the listener page.
///
/// Pure environment detection and safe localStorage persistence so a regular
/// congregant on a phone is shown one calm suggestion (Safari Share steps on
/// iOS, 1-tap native install on Android Chrome), and never shown it on desktop,
/// when already launched from the Home Screen, or after dismissing.

export const INSTALL_PROMPT_DISMISSED_KEY = "clt.installPromptDismissed";

export type InstallPromptKind = "ios" | "android" | "none";

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export interface InstallPromptEnv {
  userAgent: string;
  maxTouchPoints?: number;
  isStandalone: boolean;
  hasDeferredPrompt: boolean;
  dismissed: boolean;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  return storage === undefined ? defaultStorage() : storage;
}

/// True for iOS/iPadOS Safari (where Share -> Add to Home Screen is available),
/// excluding third-party iOS browsers and in-app webviews that lack Safari's
/// Add to Home Screen sheet.
export function isIosSafari(userAgent: string, maxTouchPoints = 0): boolean {
  const isIosDevice =
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
  if (!isIosDevice) return false;
  if (!/Safari/i.test(userAgent)) return false;
  // Exclude third-party iOS browsers and in-app webviews (Google App, Meta,
  // DuckDuckGo, etc.) whose UAs still contain "Safari/" but lack Safari's
  // Add to Home Screen action.
  if (
    /CriOS|FxiOS|EdgiOS|OPiOS|GSA|FBAN|FBAV|Instagram|DuckDuckGo|LinkedInApp|Line|MicroMessenger|Focus|YaBrowser/i.test(
      userAgent,
    )
  ) {
    return false;
  }
  return true;
}

export function isAndroidDevice(userAgent: string): boolean {
  return /Android/i.test(userAgent);
}

/// True when the page is already running as an installed Home Screen web app.
export function isStandaloneMode(
  matchMediaFn?: ((query: string) => { matches: boolean }) | null,
  nav?: { standalone?: boolean } | null,
): boolean {
  try {
    const mm =
      matchMediaFn !== undefined
        ? matchMediaFn
        : typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? window.matchMedia.bind(window)
          : null;
    if (mm && mm("(display-mode: standalone)").matches) return true;
  } catch {
    // Ignore matchMedia errors in restricted environments.
  }
  try {
    const n =
      nav !== undefined
        ? nav
        : typeof navigator !== "undefined"
          ? (navigator as Navigator & { standalone?: boolean })
          : null;
    if (n?.standalone === true) return true;
  } catch {
    // Ignore navigator access errors.
  }
  return false;
}

export function isInstallPromptDismissed(storage?: StorageLike | null): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(INSTALL_PROMPT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissInstallPrompt(storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(INSTALL_PROMPT_DISMISSED_KEY, "1");
  } catch {
    // Private browsing or quota exceeded — dismissal stays in-memory for this visit.
  }
}

/// Decides which Home Screen prompt (if any) to show on the join panel.
export function resolveInstallPrompt(env: InstallPromptEnv): InstallPromptKind {
  if (env.dismissed || env.isStandalone) return "none";
  if (env.hasDeferredPrompt && isAndroidDevice(env.userAgent)) return "android";
  if (isIosSafari(env.userAgent, env.maxTouchPoints ?? 0)) return "ios";
  return "none";
}
