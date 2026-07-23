import { Settings } from "../lib/settings";
import { el } from "./dom";
import type { ScreenId } from "./router";
import type { Screen } from "./screens/screen";
import { DiagnosticsScreen } from "./screens/diagnosticsScreen";
import { LiveScreen } from "./screens/liveScreen";
import { SettingsScreen } from "./screens/settingsScreen";
import { AppStore } from "./store";

/// App shell: persistent header + nav, a single mounted screen at a time, and
/// the app-level concerns (wake lock, unload guard) that must not belong to a
/// screen. The store and the <audio> sink live above the screens so navigating
/// between them during a service never interrupts translation.
export function mountApp(root: HTMLElement): void {
  new App(root).init();
}

const NAV: { id: ScreenId; label: string }[] = [
  { id: "live", label: "Live" },
  { id: "settings", label: "Settings" },
  { id: "diagnostics", label: "Diagnostics" },
];

class App {
  private readonly store: AppStore;
  private readonly screens: Record<ScreenId, Screen>;
  private readonly navButtons = new Map<ScreenId, HTMLButtonElement>();
  private screenHost!: HTMLElement;
  private mounted: { id: ScreenId; screen: Screen } | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  constructor(private readonly root: HTMLElement) {
    const audioElement = document.getElementById("translated-audio") as HTMLAudioElement;
    this.store = new AppStore({ settings: new Settings(localStorage), audioElement });
    this.screens = {
      live: new LiveScreen(this.store),
      settings: new SettingsScreen(this.store),
      diagnostics: new DiagnosticsScreen(this.store),
    };
  }

  init(): void {
    const header = el("header", { class: "console" }, [
      el("h1", {}, ["Church Live Translate"]),
      el(
        "nav",
        { class: "nav" },
        NAV.map(({ id, label }) => {
          const button = el("button", { class: "nav-item", onclick: () => this.store.navigate(id) }, [
            label,
          ]);
          this.navButtons.set(id, button);
          return button;
        }),
      ),
    ]);
    this.screenHost = el("div", { class: "screen-host" });
    this.root.replaceChildren(
      header,
      this.screenHost,
      el("p", { class: "footer-note" }, [
        "Runs in Chrome or Edge · audio is never recorded or stored",
      ]),
    );

    this.store.subscribe(() => this.render());
    this.render();
    if (this.store.settings.token) {
      void this.store.loadDevices();
      if (this.store.settings.engine === "cascade") void this.store.loadVoices();
    }

    // Elapsed time / session age tick while a service is running.
    setInterval(() => {
      if (this.store.channel?.isActive) this.mounted?.screen.update();
    }, 1000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.store.channel?.isActive) {
        void this.acquireWakeLock();
      }
    });
    window.addEventListener("beforeunload", (event) => {
      if (this.store.channel?.isActive) event.preventDefault();
    });

    // Wake lock follows the live session.
    let wasActive = false;
    this.store.subscribe(() => {
      const active = this.store.channel?.isActive ?? false;
      if (active && !wasActive) void this.acquireWakeLock();
      if (!active && wasActive) this.releaseWakeLock();
      wasActive = active;
    });
  }

  private render(): void {
    const target = this.store.screen;
    if (this.mounted?.id !== target) {
      this.mounted?.screen.unmount();
      const screen = this.screens[target];
      screen.mount(this.screenHost);
      this.mounted = { id: target, screen };
    } else {
      this.mounted.screen.update();
    }
    for (const [id, button] of this.navButtons) {
      button.classList.toggle("active", id === target);
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (!("wakeLock" in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      /* denied (battery saver etc.) — translation is unaffected */
    }
  }

  private releaseWakeLock(): void {
    void this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
  }
}
