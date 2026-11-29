import { describe, expect, it } from "vitest";
import {
  dismissInstallPrompt,
  INSTALL_PROMPT_DISMISSED_KEY,
  isAndroidDevice,
  isInstallPromptDismissed,
  isIosSafari,
  isStandaloneMode,
  resolveInstallPrompt,
  type StorageLike,
} from "./installPrompt";

const IPHONE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const IPHONE_CHROME_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1";
const IPHONE_GOOGLE_APP_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/320.0.642 Mobile/15E148 Safari/604.1";
const IPHONE_INSTAGRAM_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F90 Instagram 336.0.0.35.90 Safari/604.1";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.113 Mobile Safari/537.36";
const DESKTOP_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

function memoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function throwingStorage(): StorageLike {
  return {
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
  };
}

describe("installPrompt", () => {
  it("identifies iOS and iPadOS Safari without matching desktop, Chrome, or in-app webviews on iOS", () => {
    expect(isIosSafari(IPHONE_SAFARI_UA, 5)).toBe(true);
    expect(isIosSafari(IPAD_DESKTOP_UA, 5)).toBe(true);
    expect(isIosSafari(IPAD_DESKTOP_UA, 0)).toBe(false);
    expect(isIosSafari(IPHONE_CHROME_UA, 5)).toBe(false);
    expect(isIosSafari(IPHONE_GOOGLE_APP_UA, 5)).toBe(false);
    expect(isIosSafari(IPHONE_INSTAGRAM_UA, 5)).toBe(false);
    expect(isIosSafari(ANDROID_CHROME_UA, 5)).toBe(false);
    expect(isIosSafari(DESKTOP_CHROME_UA, 0)).toBe(false);
  });

  it("identifies Android devices", () => {
    expect(isAndroidDevice(ANDROID_CHROME_UA)).toBe(true);
    expect(isAndroidDevice(IPHONE_SAFARI_UA)).toBe(false);
    expect(isAndroidDevice(DESKTOP_CHROME_UA)).toBe(false);
  });

  it("shows ios prompt on first-visit iPhone Safari", () => {
    expect(
      resolveInstallPrompt({
        userAgent: IPHONE_SAFARI_UA,
        maxTouchPoints: 5,
        isStandalone: false,
        hasDeferredPrompt: false,
        dismissed: false,
      }),
    ).toBe("ios");
  });

  it("shows android prompt only when beforeinstallprompt has been captured on Android", () => {
    expect(
      resolveInstallPrompt({
        userAgent: ANDROID_CHROME_UA,
        isStandalone: false,
        hasDeferredPrompt: false,
        dismissed: false,
      }),
    ).toBe("none");

    expect(
      resolveInstallPrompt({
        userAgent: ANDROID_CHROME_UA,
        isStandalone: false,
        hasDeferredPrompt: true,
        dismissed: false,
      }),
    ).toBe("android");
  });

  it("returns none on desktop even if beforeinstallprompt was captured", () => {
    expect(
      resolveInstallPrompt({
        userAgent: DESKTOP_CHROME_UA,
        maxTouchPoints: 0,
        isStandalone: false,
        hasDeferredPrompt: true,
        dismissed: false,
      }),
    ).toBe("none");
  });

  it("returns none when already standalone or previously dismissed", () => {
    expect(
      resolveInstallPrompt({
        userAgent: IPHONE_SAFARI_UA,
        maxTouchPoints: 5,
        isStandalone: true,
        hasDeferredPrompt: false,
        dismissed: false,
      }),
    ).toBe("none");

    expect(
      resolveInstallPrompt({
        userAgent: ANDROID_CHROME_UA,
        isStandalone: false,
        hasDeferredPrompt: true,
        dismissed: true,
      }),
    ).toBe("none");
  });

  it("detects standalone mode via display-mode media query or navigator.standalone", () => {
    expect(isStandaloneMode((q) => ({ matches: q === "(display-mode: standalone)" }), {})).toBe(
      true,
    );
    expect(isStandaloneMode(() => ({ matches: false }), { standalone: true })).toBe(true);
    expect(isStandaloneMode(() => ({ matches: false }), { standalone: false })).toBe(false);
    expect(isStandaloneMode(null, null)).toBe(false);
  });

  it("persists dismissal safely and handles storage failures without throwing", () => {
    const store = memoryStorage();
    expect(isInstallPromptDismissed(store)).toBe(false);
    dismissInstallPrompt(store);
    expect(store.data.get(INSTALL_PROMPT_DISMISSED_KEY)).toBe("1");
    expect(isInstallPromptDismissed(store)).toBe(true);

    const broken = throwingStorage();
    expect(isInstallPromptDismissed(broken)).toBe(false);
    expect(() => dismissInstallPrompt(broken)).not.toThrow();
    expect(isInstallPromptDismissed(null)).toBe(false);
    expect(() => dismissInstallPrompt(null)).not.toThrow();
  });
});
