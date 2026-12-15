import { doorView } from "./door";
import { Settings } from "../lib/settings";
import { shouldOfferTour } from "../lib/tour";
import { el, holdInert, linkFieldLabels } from "./dom";
import { appVersion, hasUnreadNotes, latestNoteDate, RELEASE_NOTES } from "../lib/releaseNotes";
import type { ScreenId } from "./router";
import type { Screen } from "./screens/screen";
import { LiveScreen } from "./screens/liveScreen";
import { SettingsScreen } from "./screens/settingsScreen";
import { SetupScreen } from "./screens/setupScreen";
import { GateScreen } from "./screens/gateScreen";
import { Tour } from "./tour";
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
  /// The operator asked for the sign-in door while a session is running (see
  /// `signedOutBanner`). Cleared as soon as the account is back.
  private gateRequested = false;
  /// Shown over a running session whose account has gone: the session stays
  /// on screen, and this is the way back in. Without it the console said
  /// "sign in again" with nowhere to do it until the service was ended —
  /// and included-time feeds stop at their next reconnect without a sign-in.
  private readonly signedOutBanner = el("div", { class: "banner warn signed-out-banner" }, [
    "Signed out. The session keeps running, but included translation time and room hosting need the account — sign in again before the next reconnect. ",
    el("button", { onclick: () => this.requestGate(true) }, ["Sign in"]),
  ]);
  /// The way back from the door to a session that is still running.
  private readonly backToSession = el(
    "button",
    { class: "subtle back-to-session", onclick: () => this.requestGate(false) },
    ["← Back to the live session"],
  );
  private readonly tour: Tour;
  private wakeLock: WakeLockSentinel | null = null;
  /// The nameplate: model number, then the firmware revision it is running.
  /// Static, like a plate riveted to a case — the thing you PRESS to read the
  /// revision history is its own labelled control (`notesButton`), because a
  /// clickable nameplate is a secret and this needs to be found by somebody
  /// who does not already know it is there.
  private readonly modelTag = el("span", { class: "model-tag" }, [
    appVersion() === null ? "CLT-1" : `CLT-1 v${appVersion()!}`,
  ]);
  private readonly notesButton = el("button", { class: "notes-button" }, ["Patch notes"]);
  private notesOverlay: HTMLElement | null = null;
  /// Closes the open panel, or null when none is up.
  private closeNotes: (() => void) | null = null;
  /// Whether the panel has already opened itself this page load, so a console
  /// left running all morning cannot have it reappear behind the operator.
  private notesAutoShown = false;

  constructor(private readonly root: HTMLElement) {
    const audioElement = document.getElementById("translated-audio") as HTMLAudioElement;
    this.store = new AppStore({ settings: new Settings(localStorage), audioElement });
    this.gate = new GateScreen(this.store);
    this.tour = new Tour(this.store);
    this.store.tour = this.tour;
    this.screens = {
      live: new LiveScreen(this.store),
      setup: new SetupScreen(this.store),
      settings: new SettingsScreen(this.store),
    };
  }

  init(): void {
    const header = el("header", { class: "console" }, [
      // Hardware has a nameplate: wordmark plus model number. Pressing the
      // model number gives the revision history, the way a piece of equipment
      // tells you its firmware — no new place in the navigation, and nothing
      // added to a screen the operator reads under time pressure.
      el("h1", {}, ["Every Tongue", this.modelTag]),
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
      this.notesButton,
    ]);
    this.header = header;
    this.screenHost = el("div", { class: "screen-host" });
    this.footer = el("p", { class: "footer-note" }, [
      "Runs in Chrome or Edge · audio is never recorded or stored",
    ]);
    this.root.replaceChildren(header, this.signedOutBanner, this.screenHost, this.backToSession, this.footer);

    this.notesButton.addEventListener("click", () => this.showNotes());
    this.markNotes();

    this.store.subscribe(() => this.render());
    this.render();
    // Picks up a session the browser already holds and pulls the church's
    // settings in behind it. Not awaited: the console must be usable on the
    // settings it already has while this resolves, or a slow network would
    // delay a service.
    void this.store.account.init();

    // The walkthrough waits for the door: an operator still signing in has not
    // arrived yet, and pointing at Settings behind a login is nonsense. Once
    // per machine, and only on a console with nothing configured.
    let offered = false;
    this.store.subscribe(() => {
      if (offered || this.gate.blocks) return;
      if (this.store.settings.tourSeen) return;
      if (!shouldOfferTour(this.store.setupSnapshot)) return;
      offered = true;
      this.tour.start();
    });
    // After the door, and after the tour has had its say about a first run.
    this.store.subscribe(() => {
      if (offered) return;
      this.maybeAutoShowNotes();
    });
    // A session started from the remote, while the panel sat open at the
    // desk, must not leave the Live screen inert behind it: nobody at the
    // desk may be there to click it away. Only at the moment the session
    // opens: an operator who opens the notes mid-service keeps them.
    let wasOpen = this.store.sessionOpen;
    this.store.subscribe(() => {
      const open = this.store.sessionOpen;
      if (open && !wasOpen) this.closeNotes?.();
      wasOpen = open;
    });
    this.maybeAutoShowNotes();
    // Devices are what the Setup checklist reports on, so they load as soon as
    // the console has any credential — not only once a key is selected.
    if (this.store.canOperate) void this.store.loadDevices();

    // The control room opens on boot when the church has turned remote control
    // on, NOT on Go Live: the whole point of a paired device is that it can
    // start the service from wherever the operator is standing, and a room that
    // only opened once somebody had already pressed Go Live at the desk would
    // be a remote for a console nobody is at. On a deployment with accounts
    // the store waits for the sign-in to settle before it opens the room: a
    // room asked for while it was still loading went out unsigned, was
    // refused, and stayed shut.
    this.store.startRemote();

    // Elapsed time / session age tick while a service is running.
    setInterval(() => {
      // The rail's clock ticks whichever screen is up: an operator who spent
      // the sermon in Settings must come back to three minutes of history.
      if (this.store.sessionOpen) this.store.sampleActivity();
      // While a session is open, not while the FIRST feed is up: with that
      // feed failed, nothing redrew the second one's clock, its timeline, or
      // the moment its Restart becomes available.
      if (this.store.sessionOpen) this.mounted?.screen.update();
    }, 1000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.store.channel?.isActive) {
        void this.acquireWakeLock();
      }
    });
    window.addEventListener("beforeunload", (event) => {
      if (this.store.channel?.isActive) event.preventDefault();
    });
    // The event log's unsent lines pass to whichever console page opens next
    // (lib/eventOutbox.ts): on a reload, that is the page about to load.
    window.addEventListener("pagehide", () => this.store.eventOutbox.release());

    // Wake lock follows the live session.
    let wasActive = false;
    this.store.subscribe(() => {
      const active = this.store.channel?.isActive ?? false;
      if (active && !wasActive) void this.acquireWakeLock();
      if (!active && wasActive) this.releaseWakeLock();
      wasActive = active;
    });
  }

  /// The unread dot, driven by the newest note's date against what this
  /// console has been shown. Not a count: the operator does not need to know
  /// there are six lines, only that there is something they have not read.
  private markNotes(): void {
    const unread = hasUnreadNotes(this.store.settings.notesSeenDate);
    this.notesButton.classList.toggle("has-news", unread);
  }

  /// Show the notes once, by themselves, on a console that has been updated
  /// under its operator.
  ///
  /// The whole problem is that nobody goes looking: a feature that shipped on
  /// Sunday is undiscoverable by the Sunday after, and a dot on a button is
  /// only found by someone already scanning the masthead. So on an updated
  /// console the panel opens itself, once, at the start of a page load.
  ///
  /// Every condition below is about NOT doing it at a bad moment:
  ///
  /// - behind the door, an operator has not arrived yet and is looking at a
  ///   sign-in, not a console;
  /// - on a console with nothing configured this is somebody's first ever run,
  ///   and a history of changes to a thing they have never used is noise —
  ///   `shouldOfferTour` owns that moment, and two panels fighting over one
  ///   screen is worse than either;
  /// - `notesAutoShown` means once per load, never again behind their back;
  /// - and a live session can never reach here, because this runs at startup —
  ///   but the guard is written down anyway, because the day someone calls it
  ///   from somewhere else is the day it covers a running service.
  private maybeAutoShowNotes(): void {
    if (this.notesAutoShown || this.notesOverlay) return;
    if (this.gate.blocks) return;
    if (!this.store.canOperate) return;
    // A session that is open, not only a first feed that is up: with that
    // feed failed and retrying, the service is still running.
    if (this.store.sessionOpen) return;
    if (!hasUnreadNotes(this.store.settings.notesSeenDate)) return;
    this.notesAutoShown = true;
    this.showNotes();
  }

  /// The revision history, over the console rather than instead of it.
  ///
  /// Dismissed by a click anywhere or Escape, and built fresh each time it is
  /// opened rather than kept in the DOM — it is read once in a while, never
  /// during a service, and a panel that could sit invisibly over a live screen
  /// is a worse thing to own than the cost of rebuilding a short list.
  ///
  /// Opening it IS reading it: the dot clears here rather than on a "mark as
  /// read" control, because an operator who opened the panel and then had to
  /// dismiss a badge separately would rightly wonder what else they had missed.
  ///
  /// While it is up, the console beneath it is `inert`: not focusable, not
  /// clickable, not read by a screen reader. Without that, Tab walked straight
  /// out of the panel and onto the transport behind the scrim — an invisible
  /// focus ring on GO LIVE, one Enter away. Focus is handed to the panel's own
  /// Close on open and back to wherever it came from on close, so a keyboard
  /// operator is never left pointing at nothing.
  private showNotes(): void {
    if (this.notesOverlay) return;
    const previouslyFocused = document.activeElement;
    let releaseInert: (() => void) | null = null;
    const close = (): void => {
      this.notesOverlay?.remove();
      this.notesOverlay = null;
      this.closeNotes = null;
      document.removeEventListener("keydown", onKey);
      releaseInert?.();
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") close();
    };
    const closeButton = el("button", { class: "subtle", onclick: () => close() }, ["Close"]);
    const overlay = el("div", { class: "notes-overlay", onclick: () => close() }, [
      el(
        "div",
        // The panel itself is not a dismiss target: an operator reading a line
        // and clicking to place the cursor should not lose the page.
        { class: "notes-panel", onclick: (e: Event) => e.stopPropagation() },
        [
          el("div", { class: "notes-head" }, [
            el("span", { class: "silkscreen" }, ["Patch notes"]),
            closeButton,
          ]),
          ...RELEASE_NOTES.map((note) =>
            el("div", { class: "notes-entry" }, [
              el("div", { class: "notes-date" }, [note.date]),
              el("div", { class: "notes-title" }, [note.title]),
              el(
                "ul",
                { class: "notes-list" },
                note.lines.map((line) => el("li", {}, [line])),
              ),
            ]),
          ),
        ],
      ),
    ]);
    document.body.append(overlay);
    document.addEventListener("keydown", onKey);
    this.notesOverlay = overlay;
    this.closeNotes = close;
    releaseInert = holdInert(this.root);
    closeButton.focus();

    this.store.settings.notesSeenDate = latestNoteDate();
    this.markNotes();
  }

  private requestGate(open: boolean): void {
    this.gateRequested = open;
    this.render();
  }

  private render(): void {
    // The door comes before the instrument. Nav and footer go with it, so an
    // operator who is not through yet is not looking at a masthead for a
    // console they cannot reach.
    // Never ON ITS OWN over a running service. If the account goes while
    // feeds are translating, the operator keeps the tally and End Session,
    // with a banner that opens the door when THEY choose to — and a way back
    // from it. With no session, the door simply comes up.
    if (!this.gate.blocks) this.gateRequested = false;
    const { door, banner, back } = doorView({
      blocks: this.gate.blocks,
      sessionOpen: this.store.sessionOpen,
      requested: this.gateRequested,
    });
    this.signedOutBanner.style.display = banner ? "" : "none";
    this.backToSession.style.display = back ? "" : "none";
    if (door) {
      if (!this.gateShown) {
        this.mounted?.screen.unmount();
        this.mounted = null;
        this.gate.mount(this.screenHost);
        linkFieldLabels(this.screenHost);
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
      linkFieldLabels(this.screenHost);
      this.mounted = { id: target, screen };
    } else {
      this.mounted.screen.update();
    }
    for (const [id, button] of this.navButtons) {
      button.classList.toggle("active", id === target);
    }
    // The tour points at real elements, so it has to re-measure whenever the
    // thing it is pointing at may have moved.
    this.tour.render();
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
