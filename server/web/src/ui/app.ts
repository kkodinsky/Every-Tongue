import { Settings } from "../lib/settings";
import { el } from "./dom";
import type { ScreenId } from "./router";
import type { Screen } from "./screens/screen";
import { LiveScreen } from "./screens/liveScreen";
import { SettingsScreen } from "./screens/settingsScreen";
import { SetupScreen } from "./screens/setupScreen";
import { GateScreen } from "./screens/gateScreen";
import { AppStore } from "./store";

/// App shell: persistent header + nav, a single mounted screen at a time, and
/// the app-level concerns (wake lock, unload guard) that must not belong to a
/// screen. The store and the <audio> sink live above the screens so navigating
/// between them during a service never interrupts translation.
export function mountApp(root: HTMLElement): void {
  new App(root).init();
}

// Setup sits between them: it is where an unconfigured console lands, and the
// pre-service check for the volunteer who did not set this laptop up.
const NAV: { id: ScreenId; label: string }[] = [
  { id: "live", label: "Live" },
  { id: "setup", label: "Setup" },
  { id: "settings", label: "Settings" },
];

class App {
  private readonly store: AppStore;
  private readonly screens: Record<ScreenId, Screen>;
  private readonly navButtons = new Map<ScreenId, HTMLButtonElement>();
  private screenHost!: HTMLElement;
  private header!: HTMLElement;
  private footer!: HTMLElement;
  private mounted: { id: ScreenId; screen: Screen } | null = null;
  private readonly gate: GateScreen;
  private gateShown = false;
  private wakeLock: WakeLockSentinel | null = null;

  constructor(private readonly root: HTMLElement) {
    const audioElement = document.getElementById("translated-audio") as HTMLAudioElement;
    this.store = new AppStore({ settings: new Settings(localStorage), audioElement });
    this.gate = new GateScreen(this.store);
    this.screens = {
      live: new LiveScreen(this.store),
      setup: new SetupScreen(this.store),
      settings: new SettingsScreen(this.store),
    };
  }

  init(): void {
    const header = el("header", { class: "console" }, [
      // Hardware has a nameplate: wordmark plus model number.
      el("h1", {}, ["Church Live Translate", el("span", { class: "model-tag" }, ["CLT-1"])]),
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
    this.header = header;
    this.screenHost = el("div", { class: "screen-host" });
    this.footer = el("p", { class: "footer-note" }, [
      "Runs in Chrome or Edge · audio is never recorded or stored",
    ]);
    this.root.replaceChildren(header, this.screenHost, this.footer);

    this.store.subscribe(() => this.render());
    this.render();
    // Picks up a session the browser already holds and pulls the church's
    // settings in behind it. Not awaited: the console must be usable on the
    // settings it already has while this resolves, or a slow network would
    // delay a service.
    void this.store.account.init();
    // Devices are what the Setup checklist reports on, so they load as soon as
    // the console has any credential — not only once a passphrase is saved.
    if (this.store.canOperate) void this.store.loadDevices();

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
    // The door comes before the instrument. Nav and footer go with it, so an
    // operator who is not through yet is not looking at a masthead for a
    // console they cannot reach.
    if (this.gate.blocks) {
      if (!this.gateShown) {
        this.mounted?.screen.unmount();
        this.mounted = null;
        this.gate.mount(this.screenHost);
        this.gateShown = true;
      } else {
        this.gate.update();
      }
      this.header.style.display = "none";
      this.footer.style.display = "none";
      return;
    }
    if (this.gateShown) {
      this.gate.unmount();
      this.gateShown = false;
    }
    this.header.style.display = "";
    this.footer.style.display = "";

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
