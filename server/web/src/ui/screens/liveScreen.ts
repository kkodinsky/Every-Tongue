import { resolveDevice } from "../../channel/audioDevices";
import { geminiTargetName, isGeminiTarget } from "../../lib/geminiLive";
import { TRACE_SECONDS } from "../../lib/activityTrace";
import { feedViews, spokenAge, tallyFor, type SessionHealth } from "../../lib/consoleView";
import { joinBase, joinHost, joinUrl, LISTEN_PATH, qrElement } from "../../lib/joinQr";
import { DBFS_FLOOR, faderLabel } from "../../lib/audioMath";
import { GATE_FLOOR_MAX_DB, GATE_FLOOR_MIN_DB } from "../../lib/noiseGate";
import { keyLine, restartCost } from "../../lib/setup";
import type { TranslationState } from "../../lib/stateMachine";
import { clockTime, el, formatElapsed, holdInert, pointerHeld } from "../dom";
import type { PastSession } from "../../lib/account";
import { sessionCounts, sessionDay, sessionSpan } from "../../lib/pastSessions";
import type { AppStore, ChannelHandle } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// On included time a Restart is asked for twice (see `pressRestart`): how
/// long the question stays up, and how soon a second press can answer it. The
/// second is what stops a double-click from being both presses.
export const RESTART_CONFIRM_MS = 6_000;
export const RESTART_CONFIRM_MIN_MS = 400;

/// The operating surface. Built once; `update` patches state in place. The
/// caption list is reconciled by line id so it never gets rebuilt out from
/// under a scroll.
///
/// Laid out as an instrument rather than a dashboard: a status band that must
/// read from across a dim booth, a signal row that answers "is audio moving?",
/// per-feed tiles, and captions. Nothing below the band is allowed to compete
/// with it visually.
///
/// The per-feed tiles, the OUTPUT reading and the tally word are derived in
/// lib/consoleView, not here: the paired remote surface renders the same three
/// things, and two screens deciding separately whether a feed is live would
/// eventually disagree in front of an operator who has no way to tell which of
/// their instruments is wrong.

export class LiveScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private band!: HTMLElement;
  private tally!: HTMLElement;
  private configuredView!: HTMLElement;
  private unconfiguredView!: HTMLElement;
  private bandListeners!: HTMLElement;
  private bandRemote!: HTMLElement;
  private inputLine!: HTMLElement;
  private engineLine!: HTMLElement;
  private keyLine!: HTMLElement;
  private elapsed!: HTMLElement;
  private routeSummary!: HTMLElement;
  private bandError!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private captions!: HTMLElement;
  private overview!: HTMLElement;
  private captionPills!: HTMLElement;
  private transcriptNote!: HTMLElement;
  private captionFeeds: ChannelHandle[] = [];
  private selectedCaptionLanguage: string | null = null;
  private historyFeed: ChannelHandle | undefined;
  private holdButton!: HTMLButtonElement;
  private volume!: HTMLInputElement;
  private volumeReadout!: HTMLElement;
  private volumeHeld: () => boolean = () => false;
  private gateSlider!: HTMLInputElement;
  private gateReadout!: HTMLElement;
  private inputWarning!: HTMLElement;
  private bleedWarning!: HTMLElement;
  private goLiveButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private liveControls!: HTMLElement;
  private bandControls!: HTMLElement;
  private feedList!: HTMLElement;
  private bandSay!: HTMLElement;
  private bandSentence!: HTMLElement;
  private bandFacts!: HTMLElement;
  private speakerTrace!: HTMLElement;
  private speakerAge!: HTMLElement;
  private traceAxis!: HTMLElement;
  private routeTable!: HTMLElement;
  private logList!: HTMLElement;
  private listenerCard!: HTMLElement;
  private listenerCode!: HTMLElement;
  private listenerCount!: HTMLElement;
  private listenerHint!: HTMLElement;
  private listenerReopen!: HTMLButtonElement;
  private listenerClose!: HTMLButtonElement;
  /// When Close room was pressed with phones listening and is waiting for the
  /// second press; 0 when it is not asking.
  private closeArmedAtMs = 0;
  private listenerExtra!: HTMLElement;
  private listenerCantHear!: HTMLElement;
  private listenerQr!: HTMLElement;
  private listenerEnlarge!: HTMLButtonElement;
  private qrOverlay!: HTMLElement;
  private qrOverlayCode!: HTMLElement;
  private qrOverlayArt!: HTMLElement;
  /// The URL the rendered QR encodes, so an unchanged room does not re-encode
  /// on every tick of the elapsed clock.
  private renderedQrUrl: string | null = null;
  private escapeQrOverlay: ((e: KeyboardEvent) => void) | null = null;
  /// Set while the QR sheet is up: releases the console from `inert` and
  /// remembers where focus was, so closing the sheet puts a keyboard operator
  /// back on the control they came from rather than on nothing.
  private closeQrSheet: (() => void) | null = null;
  private emptyRow: HTMLElement | null = null;
  /// The stored log of past sessions, shown in the event log's own well in
  /// place of the live lines (which keep being written underneath, hidden).
  /// `list` is the organization's sessions; `session` is one of them opened.
  private pastView: "live" | "list" | "session" = "live";
  /// Counts requests, so an answer that arrives after the operator has moved
  /// on (back to the live log, or to another session) is thrown away.
  private pastRequest = 0;
  /// The list could not be read. A state of its own because the button that
  /// tries again is otherwise hidden while the list is up, and syncLogHead
  /// runs on every store update.
  private pastListFailed = false;
  private pastPanel!: HTMLElement;
  private logTitle!: HTMLElement;
  private pastButton!: HTMLButtonElement;
  private liveLogButton!: HTMLButtonElement;
  private clearLogButton!: HTMLButtonElement;
  private lastRenderedSeq = -1;
  private readonly lineNodes = new Map<number, HTMLElement>();
  private readonly feedRows: {
    row: HTMLElement;
    name: HTMLElement;
    channel: HTMLElement;
    state: HTMLElement;
    count: HTMLElement;
    trace: HTMLElement;
    restart: HTMLButtonElement;
    /// The language this tile was last drawn with (see store.restartFeed).
    language: string;
    /// When Restart was first pressed on included time and is waiting for the
    /// second press; 0 when it is not asking.
    armedAtMs: number;
  }[] = [];

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;
    // The meter reports levels to the store from here too. Setup and Settings
    // always did; Live did not, so a console that loads straight onto Live
    // never measured its input, and the "no level has been measured" warning
    // under the fader stayed up all service while the meter bounced above it.
    this.meter.onLevel = (dbfs) => this.store.noteInputLevel(dbfs);

    // The tally is a physical light: a solid block with the state word on it,
    // readable from across the booth. The transport (Go Live / End Session)
    // shares the strip so the one control that matters lives on the one thing
    // the operator actually watches.
    this.tally = el("div", { class: "tally idle" }, ["Standby"]);
    this.elapsed = el("div", { class: "elapsed" }, ["00:00"]);
    this.routeSummary = el("div", { class: "route-summary" }, []);
    // WHAT IS HAPPENING, in a sentence (lib/consoleView.sessionHealth). It takes
    // the route summary's place while a session is open: source and targets
    // are configuration, as true an hour into a dead feed as before Go Live,
    // and this field is the one read from across the booth.
    this.bandSentence = el("div", { class: "band-sentence" }, [""]);
    this.bandFacts = el("div", { class: "band-facts" }, [""]);
    this.bandSay = el("div", { class: "band-say", role: "status" }, [
      this.bandSentence,
      this.bandFacts,
    ]);
    this.bandListeners = el("div", { class: "band-listeners" }, []);
    // WHO IS DRIVING. A paired device can hold the session and end it, so the
    // band — the one field on this screen that reads from across the booth —
    // says when one is connected. It sits with the transport rather than in the
    // rail because it is a fact about control, not a stage in the signal path,
    // and because somebody walking back to the desk to find the session already
    // held needs the explanation where their eyes already are.
    //
    // Reporting only. Pairing and unpairing live in Settings, on the same rule
    // that keeps the listener toggle there: a control that can cut a device off
    // mid-service does not belong on the operating surface.
    this.bandRemote = el("div", { class: "band-remote" }, [""]);

    this.goLiveButton = el(
      "button",
      { class: "transport arm", onclick: () => this.store.goLive() },
      ["Go Live"],
    );
    this.holdButton = el("button", { onclick: () => this.store.toggleHold() }, ["Hold"]);
    this.stopButton = el(
      "button",
      { class: "transport end", onclick: () => this.store.stopLive() },
      ["End Session"],
    );
    this.bandControls = el("div", { class: "band-controls" }, [
      this.holdButton,
      this.goLiveButton,
      this.stopButton,
    ]);

    this.bandError = el("div", { class: "band-error" }, [""]);
    this.band = el("div", { class: "statusband" }, [
      this.tally,
      this.elapsed,
      this.routeSummary,
      this.bandSay,
      this.bandListeners,
      this.bandRemote,
      this.bandControls,
      this.bandError,
    ]);

    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });
    // The speaker's row on the shared clock. Not a feed tile: it has no state
    // of its own to light, only when it was heard.
    this.speakerTrace = el("div", { class: "trace trace-in" });
    this.speakerAge = el("span", { class: "trace-age" }, ["—"]);
    this.traceAxis = el("div", { class: "trace-axis" }, [
      el("span", {}, ["3 min"]),
      el("span", {}, ["2"]),
      el("span", {}, ["1"]),
      el("span", {}, ["now"]),
    ]);

    // Gate floor: an operating control like volume, so it lives on the Live
    // surface — the operator sets it against the meter, mid-service if the
    // room changes. Slider bottom = Off (below the meter's own floor, nothing
    // to gate), stored as null.
    this.gateSlider = el("input", {
      type: "range",
      min: GATE_FLOOR_MIN_DB,
      max: GATE_FLOOR_MAX_DB,
      step: 1,
      value: this.store.settings.inputFloorDb ?? GATE_FLOOR_MIN_DB,
      "aria-label": "Gate floor",
      oninput: (e) => {
        const input = e.target as HTMLInputElement;
        const v = Number(input.value);
        this.syncFaderPct(input);
        this.store.setInputFloorDb(v <= GATE_FLOOR_MIN_DB ? null : v);
      },
    });
    this.gateReadout = el("span", { class: "gate-readout" }, ["off"]);
    // The explanation is a visible line, not a hover tooltip — nobody hovers
    // for help on a booth laptop mid-service.
    const gateRow = el("div", { class: "gate-row" }, [
      el("span", { class: "microlabel" }, ["Gate"]),
      this.gateSlider,
      this.gateReadout,
    ]);
    const gateHint = el("span", { class: "hint" }, [
      "Quieter sounds are cut. Set the gate just below the speaker’s quietest words.",
    ]);
    // The meter reads PRE-gate, so a signal the gate is holding back looks
    // identical to one going through. This is the sentence that tells them
    // apart, and it is empty whenever there is nothing to report.
    this.inputWarning = el("div", { class: "hint hint-warn" }, [""]);
    // The other thing the meter cannot show: WHOSE voice is on the channel. A
    // level meter reads one number, and two people talking in turn look exactly
    // like one person talking. Same treatment as the line above — a caution
    // line in the INPUT section, empty unless there is something to report,
    // never a banner and never anything that interrupts the transport.
    this.bleedWarning = el("div", { class: "hint hint-warn" }, [""]);

    this.volume = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: this.store.volume,
      "aria-label": "Output volume",
      oninput: (e) => {
        const input = e.target as HTMLInputElement;
        this.syncFaderPct(input);
        this.store.setVolume(Number(input.value));
      },
    });
    this.volumeHeld = pointerHeld(this.volume);
    this.volumeReadout = el("span", { class: "gate-readout" }, [faderLabel(this.store.volume)]);
    // Same row grammar as the gate fader: label · fader · readout. Live-only.
    this.liveControls = el("div", { class: "gate-row fader-row" }, [
      el("span", { class: "microlabel" }, ["Output"]),
      this.volume,
      this.volumeReadout,
    ]);

    this.feedList = el("div", { class: "feed-list" });
    this.captions = el("div", { class: "captions" });
    this.inputLine = el("div", { class: "mono-line" }, [""]);
    this.engineLine = el("div", { class: "engine-line" }, [""]);
    // Whose account this session bills to. Reporting, not configuration — the
    // booth can read it mid-service without opening Settings, and a console two
    // people set up can't quietly run on the wrong one.
    this.keyLine = el("div", { class: "key-line" }, [""]);

    // Listener streaming. Phones are always on (2026-12-11): every Go Live
    // opens the room, and the one control here closes it for this session.
    // The code has to carry across a room, so it gets the largest type on the
    // screen after the status band.
    this.listenerCode = el("div", { class: "listener-code" }, ["------"]);
    this.listenerCount = el("div", { class: "listener-count" }, ["—"]);
    this.listenerHint = el("div", { class: "hint" }, [""]);
    // What the pews are reporting (store.listenersCantHear). The same amber
    // line the input warnings use, and empty the rest of the time.
    this.listenerCantHear = el("div", { class: "hint hint-warn" }, [""]);
    // Only while live with the room closed: the room took itself down (the
    // signalling store went away) and can be reopened without ending the
    // service. Without this the only path the screen showed was a restart.
    this.listenerReopen = el(
      "button",
      { class: "subtle", onclick: () => this.store.startListeners() },
      ["Reopen the room"],
    );
    // Closes the phone room for this session only; the next Go Live opens it
    // again, and nothing is saved. With phones listening it asks first, in the
    // word on the button (the same grammar as a feed's Restart): every one of
    // them goes silent, and a stray click must not do that mid-sermon.
    this.listenerClose = el(
      "button",
      { class: "subtle", onclick: () => this.pressCloseRoom() },
      ["Close room"],
    );
    // Languages a congregant asked this console to start, which nobody in the
    // booth chose and which each cost another billed session. The feed tiles in
    // ENGINE carry their state; this line is here because it is where the
    // operator is already looking when they think about phones, and because a
    // feature that can quietly add sessions has to be readable without hunting.
    this.listenerExtra = el("div", { class: "hint" }, [""]);
    // Light plate behind the code: a QR needs the contrast, and the console's
    // near-black surface would make it unreadable.
    this.listenerQr = el("div", { class: "qr-plate" });
    this.listenerEnlarge = el(
      "button",
      { class: "subtle", onclick: () => this.showQrOverlay(true) },
      ["Show big"],
    );
    this.listenerCard = el("div", { class: "listener-block listener-card" }, [
      el("div", { class: "card-head" }, [
        el("span", { class: "microlabel" }, ["Listeners"]),
        this.listenerCount,
      ]),
      el("div", { class: "listener-body" }, [
        el("div", { class: "listener-info" }, [
          this.listenerCode,
          this.listenerHint,
          this.listenerCantHear,
          this.listenerExtra,
          el("div", { class: "listener-actions" }, [
            this.listenerEnlarge,
            this.listenerClose,
            this.listenerReopen,
          ]),
        ]),
        this.listenerQr,
      ]),
    ]);

    // Projectable, because a console without a permanent code mints a new one
    // every time it goes live and no pre-made slide can carry it. (With a
    // permanent code set, this is also where the printable QR is read off the
    // screen.) Dismissed by a click anywhere or Escape: an overlay that
    // covered the console mid-service and could not be got rid of would be
    // worse than no overlay.
    this.qrOverlayArt = el("div", { class: "qr-plate qr-plate-huge" });
    this.qrOverlayCode = el("div", { class: "qr-overlay-code" }, ["------"]);
    // One code. The sheet carried a second, for the venue wifi, from
    // 2026-08-30 until 2026-12-11 (Kyler's decision to remove it).
    this.qrOverlay = el(
      "div",
      { class: "qr-overlay", onclick: () => this.showQrOverlay(false) },
      [
        el("div", { class: "qr-overlay-inner" }, [
          // A projected slide has a pastor saying what it is. A sheet by the
          // door does not, and an unlabelled QR code on a wall is a sign
          // nobody scans. One line, on both, because the operator has to be
          // able to check the sheet on screen before printing it.
          el("div", { class: "qr-overlay-title" }, ["Live translation"]),
          this.qrOverlayArt,
          this.qrOverlayCode,
          // Split so the sheet can drop the half that is only true on a
          // screen: paper cannot be clicked, and a printed instruction to click
          // is how a congregant decides the sign is not for them.
          el("div", { class: "qr-overlay-hint" }, [
            el("span", {}, [`Scan, or open ${joinHost()}${LISTEN_PATH} and enter the code`]),
            el("span", { class: "qr-dismiss" }, [" · click to close"]),
          ]),
          // Printing is what a permanent code is FOR: a sheet by the door that
          // works every week without anyone touching the console. The browser's
          // own dialog does the whole job — the print stylesheet drops the
          // console and lays this overlay out on paper — so there is nothing
          // here to build beyond asking for it.
          //
          // stopPropagation, because the overlay closes on any click through it
          // and a Print button that dismissed the thing it was printing would
          // be a fine joke exactly once.
          el(
            "button",
            {
              class: "subtle qr-print",
              onclick: (e: Event) => {
                e.stopPropagation();
                window.print();
              },
            },
            ["Print this sheet"],
          ),
        ]),
      ],
    );
    this.qrOverlay.style.display = "none";
    document.body.append(this.qrOverlay);
    this.escapeQrOverlay = (e: KeyboardEvent) => {
      if (e.key === "Escape") this.showQrOverlay(false);
    };
    document.addEventListener("keydown", this.escapeQrOverlay);

    // The screen is the block diagram: one chassis, three sections in signal
    // order, so the operator reads the machine left to right instead of
    // learning a dashboard. The route table and event log stay read-only —
    // the editable controls live in Settings so a live mis-click can't
    // reroute a running service.
    this.routeTable = el("table", { class: "routetable" });
    this.logList = el("div", { class: "log" });
    this.pastPanel = el("div", { class: "log log-past" });
    this.pastPanel.style.display = "none";

    // A printed dBFS ruler under the meter, aligned to the meter's own scale
    // (−80…0, the same mapping the segments and gate marker use). The kind of
    // silkscreen a real channel strip carries.
    const rulerDb = [-80, -60, -40, -20, -12, -6, 0];
    const ruler = el(
      "div",
      { class: "db-ruler" },
      rulerDb.map((db) =>
        el(
          "span",
          { class: "db-tick", style: `left: ${((db - DBFS_FLOOR) / -DBFS_FLOOR) * 100}%` },
          [String(db)],
        ),
      ),
    );

    // Keep the output fader beside the input meter and gate during a service.
    const inputSection = el("div", { class: "chassis-section sec-input" }, [
      el("span", { class: "silkscreen" }, ["Input & output"]),
      el("div", { class: "well meter-well" }, [this.canvas, ruler]),
      gateRow,
      gateHint,
      this.liveControls,
      this.inputWarning,
      this.bleedWarning,
      el("details", { class: "echo-help" }, [
        el("summary", {}, ["Hearing an echo?"]),
        el("p", {}, [
          "Check the mixer send first. Send only the speaker’s mic. Keep the interpreter and translated audio out of the send. Adjust mic gain at the mixer.",
        ]),
      ]),
    ]);

    // TRANSLATION — the speaker and every language on one three-minute clock.
    const speakerRow = el("div", { class: "trace-row trace-speaker" }, [
      el("div", { class: "trace-row-head" }, [
        el("div", { class: "feed-head" }, [
          el("span", { class: "feed-name" }, ["Speaker"]),
          el("span", { class: "feed-chan" }, ["input"]),
        ]),
        this.speakerAge,
      ]),
      this.speakerTrace,
    ]);
    const engineSection = el("div", { class: "chassis-section sec-feeds" }, [
      el("div", { class: "trace-head" }, [
        el("span", { class: "silkscreen" }, ["Audio activity"]),
        el("div", { class: "trace-engine" }, [this.engineLine, this.keyLine]),
      ]),
      speakerRow,
      this.feedList,
      this.traceAxis,
    ]);

    const listenerSection = el("div", { class: "chassis-section sec-listeners" }, [
      this.listenerCard,
    ]);

    const signalRail = el("div", { class: "console-rail" }, [
      inputSection,
      engineSection,
      listenerSection,
    ]);

    // Routing is pre-service reading, not mid-service operating: the
    // read-only route table and device line fold away under the rail.
    const routingDetails = el("details", { class: "routing-details" }, [
      el("summary", { class: "silkscreen" }, ["Routing & devices"]),
      el("div", { class: "routing-body" }, [this.inputLine, this.routeTable]),
    ]);

    // THE LOOM — the words are the interface, occupying the left stage of the
    // unified ET-1 chassis beside the Signal Rail.
    this.overview = el("div", { class: "caption-overview" });
    // Said on the operating screen, not only where it was switched on: whoever
    // is at the desk this week may not be who chose to keep people's words.
    this.transcriptNote = el("span", { class: "transcript-note", hidden: true });
    this.captionPills = el("div", {
      class: "caption-pills",
      role: "group",
      "aria-label": "Caption view",
    });
    const captionsBlock = el("div", { class: "display-block loom-block" }, [
      el("div", { class: "caption-head" }, [
        el("span", { class: "silkscreen" }, ["Captions"]),
        this.captionPills,
        this.transcriptNote,
      ]),
      el("div", { class: "well captions-well" }, [this.overview, this.captions]),
    ]);

    const consoleWorkspace = el("div", { class: "console-workspace" }, [
      captionsBlock,
      signalRail,
    ]);

    const consoleInstrument = el("div", { class: "chassis console-instrument" }, [
      this.band,
      consoleWorkspace,
    ]);

    const logBlock = el("div", { class: "chassis chassis-section display-block" }, [
      el("div", { class: "log-head" }, [
        (this.logTitle = el("span", { class: "silkscreen" }, ["Event log"])),
        el("div", { class: "log-actions" }, [
          // Reads what the organization's account holds (lib/eventOutbox.ts):
          // the log below is this page's last 50 lines, and a reload empties it.
          (this.pastButton = el("button", { class: "subtle", onclick: () => void this.showPastSessions() }, [
            "Past sessions",
          ]) as HTMLButtonElement),
          (this.liveLogButton = el("button", { class: "subtle", onclick: () => this.showLiveLog() }, [
            "Live log",
          ]) as HTMLButtonElement),
          (this.clearLogButton = el(
            "button",
            {
              class: "subtle",
              onclick: () => {
                this.store.errorLog.clear();
                this.store.emit();
              },
            },
            ["Clear"],
          ) as HTMLButtonElement),
        ]),
      ]),
      el("div", { class: "well log-well" }, [this.logList, this.pastPanel]),
    ]);

    this.configuredView = el("div", {}, [
      consoleInstrument,
      routingDetails,
      logBlock,
    ]);

    // A backstop, not a second teaching surface: the guard sends an
    // uncredentialed console to Setup before this screen can be reached, and
    // the checklist that explains the order lives there. Two copies of the
    // first-run instructions would drift apart.
    this.unconfiguredView = el("div", { class: "chassis chassis-section setup-card" }, [
      el("h2", {}, ["Not set up yet"]),
      el("p", {}, [
        "This console has no API key selected, so it cannot reach a translator.",
      ]),
      el("button", { onclick: () => this.store.navigate("setup") }, ["Open Setup →"]),
    ]);

    root.append(this.configuredView, this.unconfiguredView);
    this.update();
  }

  /// Close room: at once with nobody listening, otherwise on a second press
  /// within six seconds of the first.
  private pressCloseRoom(): void {
    const now = Date.now();
    const listening = this.store.listenerCount;
    if (listening > 0 && !(this.closeArmedAtMs > 0 && now - this.closeArmedAtMs <= 6000)) {
      this.closeArmedAtMs = now;
      this.listenerClose.textContent = `Close? ${listening} listening`;
      return;
    }
    this.closeArmedAtMs = 0;
    this.listenerClose.textContent = "Close room";
    this.store.closeRoom();
  }

  /// Honest gaps, per the console's own rule: before Go Live, while the room
  /// is open, after the operator closed it, or when it could not open — say
  /// which, and never show a dash that could be read as "nobody is listening"
  /// when the room was never opened.
  private updateListeners(active: boolean): void {
    const room = this.store.listenerRoom;
    const count = this.store.listenerCount;
    // A church with a permanent code can be shown its code and QR before it
    // goes live — that is the whole point of a permanent code, and the
    // operator has to be able to project or print the thing at any time. The
    // code is shown; whether anyone is LISTENING still keys off the live room,
    // so the card can never imply a service that isn't running.
    const fixed = this.store.settings.fixedRoomCode;
    const shown = room ?? fixed;
    // A glanceable copy on the strip; the full code + QR live in OUTPUT.
    this.bandListeners.textContent = room ? `${count} listening · ${room}` : "";
    this.renderQr(shown);
    this.listenerCode.textContent = shown ?? "------";
    this.listenerCode.className = `listener-code${room ? "" : " listener-code-idle"}`;
    this.listenerCount.textContent = room ? String(count) : "—";
    // Signal colour means something or isn't used: green here would read as
    // "live" while the room is still closed.
    this.listenerCount.className = `listener-count${room ? "" : " listener-count-idle"}`;
    const open = this.store.sessionOpen;
    const refused = this.store.phoneRoomRefused;
    this.listenerHint.textContent = room
      ? `${joinHost()}${LISTEN_PATH} — or scan, then enter ${room}`
      : open && this.store.roomClosedThisSession
        ? "Closed for this session. It opens again at the next Go Live."
        : open && refused
          ? `The phone room could not open: ${refused}.`
          : active
            ? // Live with no room: it closed itself (the signalling store went
              // away). "opening…" sat here for the rest of the service.
              "The room closed, so phones cannot join. The session is still running."
            : fixed
              ? `Permanent code — the QR keeps working. The room opens when you go live.`
              : "The room opens when you go live.";

    this.listenerReopen.style.display = !room && open ? "" : "none";
    this.listenerClose.style.display = room && open ? "" : "none";
    // The question goes back to the plain word on the next redraw past its
    // window, or once there is nobody left to ask about.
    if (
      this.closeArmedAtMs > 0 &&
      (Date.now() - this.closeArmedAtMs > 6000 || !room || this.store.listenerCount === 0)
    ) {
      this.closeArmedAtMs = 0;
      this.listenerClose.textContent = "Close room";
    }

    // Named, counted, and against the ceiling — the three things somebody
    // paying for these needs. Absent entirely when nobody has asked for one,
    // so a church that never sees this feature never sees a line about it.
    const extra = this.store.onDemandChannels;
    this.listenerExtra.textContent =
      extra.length === 0
        ? ""
        : `On request: ${extra.map((c) => geminiTargetName(c.targetLanguage)).join(", ")} ` +
          `— ${extra.length}/${this.store.onDemandLimit} extra feeds`;
    this.listenerExtra.style.display = extra.length === 0 ? "none" : "";
  }

  /// Re-encodes only when the room actually changes; the update loop runs on
  /// every clock tick and QR encoding is not free.
  private renderQr(room: string | null): void {
    if (!room) {
      this.renderedQrUrl = null;
      this.listenerQr.replaceChildren();
      this.listenerQr.style.display = "none";
      this.listenerEnlarge.style.display = "none";
      this.showQrOverlay(false);
      return;
    }
    this.listenerQr.style.display = "";
    this.listenerEnlarge.style.display = "";
    const url = joinUrl(joinBase(), room);
    if (url === this.renderedQrUrl) return;
    this.renderedQrUrl = url;

    const svg = qrElement(url);
    // Fall back to the code alone rather than an empty box: the code always
    // works, and a blank plate would read as a broken feature.
    if (!svg) {
      this.listenerQr.style.display = "none";
      this.listenerEnlarge.style.display = "none";
      return;
    }
    this.listenerQr.replaceChildren(svg);
    const big = qrElement(url);
    if (big) this.qrOverlayArt.replaceChildren(big);
    this.qrOverlayCode.textContent = room;
  }

  /// The sheet is parented to body and covers the console; while it is up the
  /// console beneath it is `inert`, so Tab cannot reach End Session behind a
  /// projected QR code. Same hold as the patch-notes overlay in app.ts — and
  /// counted with it, so closing one never frees the console under the other.
  private showQrOverlay(visible: boolean): void {
    this.qrOverlay.style.display = visible ? "" : "none";
    if (visible) {
      if (this.closeQrSheet) return;
      const app = document.getElementById("app") ?? this.root;
      const release = holdInert(app);
      const previouslyFocused = document.activeElement;
      this.qrOverlay.tabIndex = -1;
      this.qrOverlay.focus();
      this.closeQrSheet = () => {
        release();
        if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
      };
      return;
    }
    this.closeQrSheet?.();
    this.closeQrSheet = null;
  }

  update(): void {
    this.transcriptNote.hidden = this.store.transcripts.recordingId === null;
    const note = this.store.transcripts.failing
      ? "Transcript is not being saved. See the event log."
      : this.store.transcripts.sharing
        ? "Saving transcript, shared after End Session"
        : "Saving transcript on this laptop";
    if (this.transcriptNote.textContent !== note) this.transcriptNote.textContent = note;
    const { channel, settings } = this.store;
    const configured = this.store.canOperate;
    this.unconfiguredView.style.display = configured ? "none" : "";
    this.configuredView.style.display = configured ? "" : "none";
    if (!configured) return;

    const active = channel?.isActive ?? false;
    // The transport is one physical slot: Go Live armed while idle, End
    // Session (plus Hold) while running.
    this.goLiveButton.style.display = active ? "none" : "";
    this.holdButton.style.display = active ? "" : "none";
    this.stopButton.style.display = active ? "" : "none";
    this.liveControls.style.display = this.store.sessionOpen ? "" : "none";

    this.listenerCantHear.textContent = this.store.listenersCantHear ?? "";

    const health = this.store.health;
    this.applyStatus(this.store.worstState, health);

    this.elapsed.textContent = formatElapsed(
      this.store.liveSinceMs ? Date.now() - this.store.liveSinceMs : 0,
    );
    // On failure the whole strip changes state, not a corner of it — and any
    // configured feed failing is a failure of the service.
    const failed = this.store.worstState.kind === "failed";
    const now = Date.now();
    // A feed losing its audio reddens the band exactly as a failed one does.
    // To the room they are the same thing: no translation.
    const bad = failed || health.level === "bad";
    this.band.className = `statusband${active ? "" : " state-idle"}${bad ? " failed" : ""}`;
    const open = this.store.sessionOpen;
    this.routeSummary.style.display = open ? "none" : "";
    this.bandSay.style.display = open ? "" : "none";
    this.bandSay.className = `band-say ${health.level}`;
    if (this.bandSentence.textContent !== health.sentence) {
      this.bandSentence.textContent = health.sentence;
    }
    this.bandFacts.textContent = `source ${this.sourceLabel()} · targets ${this.describeTargets()}`;

    // Constant since 2026-08-20, and kept rather than dropped: it names the
    // machine doing the translating, and README records that Gemini Live is a
    // preview API which has changed under this console before. An operator
    // reading a diagnostic wants to see which engine they are on stated, not
    // inferred from its absence.
    this.engineLine.textContent = "Gemini Live";
    // With no key selected a session runs on included time, and "No key" on
    // a console that is plainly translating read as a fault.
    this.keyLine.textContent = keyLine({
      ownKeyName: settings.geminiKeys.selectedId === null ? null : settings.geminiKeys.activeName(),
      included: this.store.included,
      active,
    });

    this.routeSummary.replaceChildren(
      el("span", {}, [`source `, el("b", {}, [this.sourceLabel()])]),
      el("br", {}),
      el("span", {}, [`targets `, el("b", {}, [this.describeTargets()])]),
    );

    // The same reading the press acts on (store.toggleHold) and the remote
    // shows: the hold that was ASKED for. Read from the socket's state, the
    // label said "Hold" on a held feed that was mid-reconnect, and pressing
    // it resumed.
    this.holdButton.textContent = this.store.isHolding ? "Resume" : "Hold";

    this.updateListeners(active);

    // Absent entirely when nothing is connected: a church that never pairs a
    // device never sees a line about the feature, and an empty "REMOTE —"
    // would be one more thing to read past in a dim room.
    const remotes = this.store.remoteCount;
    this.bandRemote.textContent =
      remotes === 0 ? "" : remotes === 1 ? "remote" : `${remotes} remotes`;
    this.bandRemote.style.display = remotes === 0 ? "none" : "";

    // Why it stopped, next to the fact that it stopped. The event log carries
    // it too, but on a narrow screen the rail is a long scroll away.
    const error = this.store.bandError;
    this.bandError.textContent = error ?? "";
    this.bandError.style.display = error ? "" : "none";

    // The meter follows whichever stream is current — the idle preview or the
    // live capture. The engine hands us a stream, so it never goes blank
    // mid-service.
    this.meter.setFloor(this.store.settings.inputFloorDb);
    if (this.store.inputStream) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.idle(this.canvas);

    // Gate control: readout always; the slider position only when the
    // operator isn't mid-drag (re-setting value under the thumb fights them).
    const floor = this.store.settings.inputFloorDb;
    this.gateReadout.textContent = floor === null ? "off" : `${floor} dBFS`;
    this.gateReadout.className = `gate-readout${floor === null ? "" : " engaged"}`;
    if (document.activeElement !== this.gateSlider) {
      this.gateSlider.value = String(floor ?? GATE_FLOOR_MIN_DB);
    }
    this.syncFaderPct(this.gateSlider);
    // Volume the same way: the remote or the Settings fader may have moved it.
    this.volumeReadout.textContent = faderLabel(this.store.volume);
    if (!this.volumeHeld()) this.volume.value = String(this.store.volume);
    this.syncFaderPct(this.volume);
    // Clears itself the moment the input rises past the floor, so it reports a
    // live condition rather than a verdict passed at Go Live.
    this.inputWarning.textContent = this.store.inputSilenceRisk ?? "";
    this.bleedWarning.textContent = this.store.interpreterBleed ?? "";

    this.reconcileFeeds(now);
    this.reconcileRoute();
    this.reconcileCaptions();
    this.reconcileLog();
    this.syncLogHead();
  }

  /// Read-only routing, so the operator can confirm where audio is going
  /// without leaving the live surface and without any way to change it.
  private reconcileRoute(): void {
    const { devices, settings } = this.store;
    const input = resolveDevice(settings.inputDeviceId, devices?.inputs ?? []);
    const output = resolveDevice(settings.outputDeviceId, devices?.outputs ?? []);
    const channel =
      settings.inputChannel === null ? "all channels" : `ch ${settings.inputChannel + 1}`;

    // The INPUT section's device line: which physical source feeds the meter.
    this.inputLine.textContent = `${this.store.inputDeviceLabel} · ${channel}`;

    const rows: [string, string][] = [
      ["In", this.deviceLabel(input.deviceId, devices?.inputs)],
      ["In ch", channel],
      ["Out", this.deviceLabel(output.deviceId, devices?.outputs)],
      ["Audio", this.store.outputState],
      ...feedViews(this.store.feedFacts()).map((feed): [string, string] => [feed.name, feed.route]),
    ];

    this.routeTable.replaceChildren(
      ...rows.map(([label, value]) =>
        el("tr", {}, [el("td", {}, [label]), el("td", {}, [value])]),
      ),
    );
  }

  private deviceLabel(id: string | null, devices?: { deviceId: string; label: string }[]): string {
    if (id === null) return "System default";
    return devices?.find((d) => d.deviceId === id)?.label ?? id;
  }

  /// Which of the log head's buttons are offered. Past sessions belong to an
  /// account, so a console without one (or signed out) is not shown a button
  /// that could only fail; if the account goes while they are open, the well
  /// returns to the live log.
  private syncLogHead(): void {
    const signedIn = this.store.account.state.kind === "signed-in";
    if (!signedIn && this.pastView !== "live") this.showLiveLog();
    const past = this.pastView !== "live";
    this.pastButton.style.display =
      signedIn && (this.pastView !== "list" || this.pastListFailed) ? "" : "none";
    this.liveLogButton.style.display = past ? "" : "none";
    this.clearLogButton.style.display = past ? "none" : "";
    this.logList.style.display = past ? "none" : "";
    this.pastPanel.style.display = past ? "" : "none";
  }

  private showLiveLog(): void {
    this.pastRequest += 1;
    this.pastView = "live";
    this.pastListFailed = false;
    this.logTitle.textContent = "Event log";
    this.pastPanel.replaceChildren();
    this.syncLogHead();
    // The live lines kept arriving while hidden; show the newest.
    this.logList.scrollTop = this.logList.scrollHeight;
  }

  private pastNote(text: string): HTMLElement {
    return el("div", { class: "log-empty" }, [text]);
  }

  private async showPastSessions(): Promise<void> {
    const request = (this.pastRequest += 1);
    this.pastView = "list";
    this.pastListFailed = false;
    this.logTitle.textContent = "Event log · past sessions";
    this.pastPanel.replaceChildren(this.pastNote("Reading…"));
    this.syncLogHead();
    const sessions = await this.store.account.pastSessions();
    if (request !== this.pastRequest) return;
    if (sessions === null) {
      this.pastPanel.replaceChildren(
        this.pastNote("Past sessions could not be read. Check the connection and try again."),
      );
      // The way to try again is the button that got here.
      this.pastListFailed = true;
      this.syncLogHead();
      return;
    }
    if (sessions.length === 0) {
      this.pastPanel.replaceChildren(
        this.pastNote("No sessions stored yet. Each session is kept here once it has run."),
      );
      return;
    }
    const now = Date.now();
    this.pastPanel.replaceChildren(
      ...sessions.map((session) => {
        const counts = sessionCounts(session);
        return el("button", { class: "log-session", onclick: () => void this.showPastSession(session) }, [
          el("span", { class: "log-session-day" }, [sessionDay(session.startedAtMs, now)]),
          el("span", { class: "log-time" }, [sessionSpan(session)]),
          el("span", { class: "log-session-counts" }, [
            counts.lines,
            ...(counts.errors ? [", ", el("span", { class: "log-session-errors" }, [counts.errors])] : []),
          ]),
        ]);
      }),
    );
  }

  private async showPastSession(session: PastSession): Promise<void> {
    const request = (this.pastRequest += 1);
    this.pastView = "session";
    this.logTitle.textContent = `Event log · ${sessionDay(session.startedAtMs, Date.now())} ${sessionSpan(session)}`;
    this.pastPanel.replaceChildren(this.pastNote("Reading…"));
    this.syncLogHead();
    const read = await this.store.account.sessionLines(session.id);
    if (request !== this.pastRequest) return;
    if (read === null) {
      this.pastPanel.replaceChildren(
        this.pastNote("This session could not be read. Check the connection and try again."),
      );
      return;
    }
    this.pastPanel.replaceChildren(
      ...read.lines.map((line) =>
        el("div", { class: `log-row ${line.kind}` }, [
          el("span", { class: "log-time" }, [clockTime(line.atMs)]),
          el("span", {}, [line.message]),
        ]),
      ),
      // Said in the log's own caution colour: a log that stops early and does
      // not say so reads as a session that ended there.
      ...(read.truncated
        ? [
            el("div", { class: "log-row device" }, [
              `Only the first ${read.lines.length} lines are shown. This session has more.`,
            ]),
          ]
        : []),
    );
    this.pastPanel.scrollTop = 0;
  }

  /// Moved verbatim from the old Diagnostics screen. Appends only genuinely-new
  /// rows by seq, which is what stops the log rebuilding itself on every store
  /// update — the drawer-collapse regression. Don't "simplify" this.
  private reconcileLog(): void {
    const entries = this.store.errorLog.entries;

    // A cleared log resets the append cursor.
    if (entries.length === 0) {
      if (!this.emptyRow) {
        this.logList.replaceChildren();
        this.emptyRow = el("div", { class: "log-empty" }, ["No events yet."]);
        this.logList.append(this.emptyRow);
      }
      this.lastRenderedSeq = -1;
      return;
    }
    if (this.emptyRow) {
      this.logList.replaceChildren();
      this.emptyRow = null;
    }
    // If the log was cleared then refilled, seq restarts below our cursor.
    if (this.lastRenderedSeq >= 0 && (entries[entries.length - 1]?.seq ?? -1) < this.lastRenderedSeq) {
      this.logList.replaceChildren();
      this.lastRenderedSeq = -1;
    }

    // Append only entries newer than what's already rendered (by seq), so
    // existing rows and the scroll position are untouched.
    let appended = false;
    for (const e of entries) {
      if (e.seq <= this.lastRenderedSeq) continue;
      this.logList.append(
        el("div", { class: `log-row ${e.kind}` }, [
          el("span", { class: "log-time" }, [clockTime(e.atMs)]),
          el("span", {}, [e.message]),
        ]),
      );
      this.lastRenderedSeq = e.seq;
      appended = true;
    }
    // Keep the DOM bounded to the retained window (evicted rows drop off top).
    while (this.logList.childElementCount > entries.length) {
      this.logList.firstElementChild?.remove();
    }
    if (appended) this.logList.scrollTop = this.logList.scrollHeight;
  }

  private applyStatus(state: TranslationState, health: SessionHealth): void {
    const { cls, label } = tallyFor(
      state.kind,
      state.kind === "reconnecting" ? state.attempt : undefined,
      health,
    );
    this.tally.className = `tally ${cls}`;
    this.tally.textContent = label;
  }

  private syncFaderPct(input: HTMLInputElement): void {
    const min = Number(input.min || 0);
    const max = Number(input.max || 1);
    const val = Number(input.value);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    input.style.setProperty("--pct", `${pct.toFixed(1)}%`);
  }

  /// One row's 36-bar speech-density trace on the three-minute scale. `gapFrom`
  /// adds the hatched stretch a stalled feed has been quiet for, so the eye
  /// lands on WHERE it stopped rather than on the absence of something.
  private paintTrace(
    host: HTMLElement,
    buckets: number[],
    gapFrom: number | null,
    gapClass = "gap",
  ): void {
    const bars = buckets.map((density) => {
      const lit = density > 0;
      const pct = lit ? Math.max(22, Math.round(density * 100)) : 14;
      return el("i", {
        class: lit ? "bar lit" : "bar",
        style: `--h: ${pct}%`,
      });
    });
    if (gapFrom !== null) {
      const from = Math.max(0, Math.min(1, gapFrom));
      bars.push(
        el("i", {
          class: gapClass,
          style: `left: ${(from * 100).toFixed(2)}%; width: ${((1 - from) * 100).toFixed(2)}%`,
        }),
      );
    }
    host.replaceChildren(...bars);
  }

  /// Auto-detected unless the operator configured optional room-language hints.
  private sourceLabel(): string {
    const known = this.store.activeRoomLanguages.filter(isGeminiTarget);
    if (known.length === 0) return "auto-detected";
    return `${known.map(geminiTargetName).join(" + ")} (hint)`;
  }

  /// What the listeners get: every listed feed ("English + Russian"), or a
  /// plain "none" when the list is empty.
  private describeTargets(): string {
    const names = this.store.settings.feeds.map((feed) => geminiTargetName(feed.targetLanguage));
    return names.length === 0 ? "none — add a language in Settings" : names.join(" + ");
  }

  /// Restart, pressed. On the organization's own key it restarts at once. On
  /// included time a restart can buy a new block, a trial is three blocks, and
  /// the button is a small target beside a readout — so the first press only
  /// asks, and the second, on the same tile within a few seconds, restarts.
  private pressRestart(index: number): void {
    const refs = this.feedRows[index];
    if (!refs) return;
    if (this.store.restartSpendsIncludedTime && this.store.canRestartFeed(index)) {
      const now = Date.now();
      const waited = now - refs.armedAtMs;
      // The question on the button is the state: only a redraw takes it down
      // (reconcileFeeds, after RESTART_CONFIRM_MS), so a press on a question
      // that is still showing always answers it, however late the redraw.
      if (refs.armedAtMs === 0) {
        refs.armedAtMs = now;
        this.update();
        return;
      }
      if (waited < RESTART_CONFIRM_MIN_MS) return;
    }
    refs.armedAtMs = 0;
    this.store.restartFeed(index, refs.language);
    this.update();
  }

  /// One tile per feed, shown even for a single feed: the tile carries the
  /// output channel and per-feed telemetry that the status band doesn't. While
  /// idle it describes the *configured* feeds, so routing can be confirmed
  /// before going live rather than discovered during the service.
  ///
  /// The facts come from the store and the view from lib/consoleView, both
  /// shared with the remote surface — see the note at the top of this file.
  private reconcileFeeds(nowMs: number): void {
    const facts = this.store.feedFacts();
    const feeds = feedViews(facts);
    const open = this.store.sessionOpen;
    const rows = this.store.activityRows();

    // The clock only means something while it is running: in standby the rows
    // are the configured feeds and where they go, with no empty timeline
    // implying three minutes of silence.
    this.traceAxis.style.display = open ? "" : "none";
    this.speakerTrace.parentElement!.style.display = open ? "" : "none";
    if (open) {
      this.paintTrace(this.speakerTrace, rows.speakerBuckets, null);
      const quiet = this.store.speakerQuietS;
      this.speakerAge.textContent =
        quiet === null ? "—" : quiet < 2 ? "now" : `${Math.round(quiet)}s ago`;
    }

    while (this.feedRows.length < feeds.length) {
      const name = el("span", { class: "feed-name" }, [""]);
      const channel = el("span", { class: "feed-chan" }, [""]);
      const state = el("span", { class: "feed-state" }, [el("span", { class: "dot" }), ""]);
      const count = el("span", { class: "trace-age" }, [""]);
      const trace = el("div", { class: "trace" });
      const index = this.feedRows.length;
      const restart = el(
        "button",
        {
          class: "subtle feed-restart",
          onclick: () => this.pressRestart(index),
          onkeydown: (event: Event) => {
            if ((event as KeyboardEvent).repeat) event.preventDefault();
          },
        },
        ["Restart"],
      );
      const row = el("div", { class: "feed-row trace-row" }, [
        el("div", { class: "trace-row-head" }, [
          el("div", { class: "feed-head" }, [name, channel]),
          el("div", { class: "feed-foot" }, [
            state,
            el("div", { class: "feed-meta" }, [restart, count]),
          ]),
        ]),
        trace,
      ]);
      this.feedRows.push({ row, name, channel, state, count, trace, restart, language: "", armedAtMs: 0 });
      this.feedList.append(row);
    }
    while (this.feedRows.length > feeds.length) {
      this.feedRows.pop()?.row.remove();
    }

    feeds.forEach((feed, i) => {
      const refs = this.feedRows[i]!;
      if (refs.name.textContent !== feed.name) refs.name.textContent = feed.name;
      if (refs.channel.textContent !== feed.route) refs.channel.textContent = feed.route;
      // The dot is the first child; only the trailing text node changes.
      const label = refs.state.lastChild;
      if (label && label.textContent !== feed.stateWord) label.textContent = feed.stateWord;
      const fact = facts[i]!;
      const age = open ? spokenAge(fact, nowMs) : "";
      if (refs.count.textContent !== age) refs.count.textContent = age;
      refs.restart.style.display = open ? "" : "none";
      const can = this.store.canRestartFeed(i);
      if (
        refs.armedAtMs !== 0 &&
        (!open ||
          !can ||
          refs.language !== fact.language ||
          !this.store.restartSpendsIncludedTime ||
          nowMs - refs.armedAtMs > RESTART_CONFIRM_MS)
      ) {
        refs.armedAtMs = 0;
      }
      const armed = refs.armedAtMs !== 0;
      refs.language = fact.language;
      refs.restart.disabled = !can;
      const connecting = fact.kind === "connecting" || fact.kind === "reconnecting";
      const cost = restartCost(this.store.included, fact.kind === "failed" || connecting);
      const restartWord = armed ? cost.word : "Restart";
      if (refs.restart.textContent !== restartWord) refs.restart.textContent = restartWord;
      refs.restart.classList.toggle("asking", armed);
      const restartLabel = armed
        ? `Restart ${feed.name}: press again to confirm. ${cost.detail}`
        : `Restart ${feed.name}`;
      if (refs.restart.getAttribute("aria-label") !== restartLabel) {
        refs.restart.setAttribute("aria-label", restartLabel);
      }
      const restartTitle = armed
        ? `Press again to restart ${feed.name}. ${cost.detail}`
        : can
        ? `Reconnect ${feed.name} only. Other languages keep going.`
        : connecting
          ? `${feed.name} is already connecting.`
          : `Nobody is listening to ${feed.name}.`;
      if (refs.restart.title !== restartTitle) refs.restart.title = restartTitle;
      refs.row.className = `feed-row trace-row ${feed.cls}`.trim();
      const buckets = rows.feedBuckets[i];
      refs.trace.style.display = open ? "" : "none";
      refs.trace.style.visibility = open && !buckets ? "hidden" : "";
      if (open && buckets) {
        const off = feed.stateWord === "silent" || feed.stateWord === "quiet";
        const since = !off
          ? null
          : typeof fact.lastSpokenAtMs === "number"
            ? 1 - (nowMs - fact.lastSpokenAtMs) / 1000 / TRACE_SECONDS
            : 0;
        this.paintTrace(
          refs.trace,
          buckets,
          since,
          feed.stateWord === "quiet" ? "gap gap-warn" : "gap",
        );
      } else {
        refs.trace.replaceChildren();
      }
    });
  }

  private syncCaptionPills(): void {
    for (const btn of this.captionPills.children) {
      const elBtn = btn as HTMLButtonElement;
      const lang = elBtn.dataset["lang"] || null;
      elBtn.setAttribute("aria-pressed", String(lang === this.selectedCaptionLanguage));
    }
  }

  // Keep the overview in desk order. An on-request feed can disappear
  // between updates, so preserve the history selection by channel identity.
  private captionSelection(): ChannelHandle | undefined {
    const feeds = [...this.store.channels, ...this.store.onDemandChannels];
    if (feeds.length !== this.captionFeeds.length || feeds.some((f, i) => f !== this.captionFeeds[i])) {
      this.captionFeeds = feeds;
      if (
        this.selectedCaptionLanguage !== null &&
        !feeds.some((f) => f.targetLanguage === this.selectedCaptionLanguage)
      ) {
        this.selectedCaptionLanguage = null;
      }
      const selectView = (lang: string | null) => {
        this.selectedCaptionLanguage = lang;
        this.syncCaptionPills();
        this.reconcileCaptions();
      };
      this.captionPills.replaceChildren(
        el(
          "button",
          {
            type: "button",
            class: "caption-pill",
            "data-lang": "",
            "aria-pressed": String(this.selectedCaptionLanguage === null),
            onclick: () => selectView(null),
          },
          ["All"],
        ),
        ...feeds.map((feed) =>
          el(
            "button",
            {
              type: "button",
              class: "caption-pill",
              "data-lang": feed.targetLanguage,
              "aria-pressed": String(this.selectedCaptionLanguage === feed.targetLanguage),
              onclick: () => selectView(feed.targetLanguage),
            },
            [geminiTargetName(feed.targetLanguage)],
          ),
        ),
      );
      this.overview.replaceChildren();
    } else {
      this.syncCaptionPills();
    }
    const selected = this.selectedCaptionLanguage
      ? feeds.find((f) => f.targetLanguage === this.selectedCaptionLanguage)
      : undefined;
    this.captionPills.hidden = feeds.length === 0;
    this.overview.hidden = feeds.length === 0 || !!selected;
    const showingHistory = this.captions.hidden && this.overview.hidden;
    this.captions.hidden = !this.overview.hidden;
    if (showingHistory) this.captions.scrollTop = this.captions.scrollHeight;
    if (!this.overview.hidden) {
      const source = feeds.find((f) => f.state.kind === "live" && f.speakerLine) ?? feeds[0];
      const views = feedViews(this.store.feedFacts());
      this.captionRow(0, "Speaker", "Auto-detected", source?.speakerLine, source?.state.kind);
      feeds.forEach((feed, i) => {
        const route = views[i]?.route ?? "on request · phones";
        this.captionRow(
          i + 1,
          geminiTargetName(feed.targetLanguage),
          route,
          feed.captions.lines.at(-1),
          feed.state.kind,
        );
      });
    }
    return selected;
  }

  private captionRow(
    index: number,
    label: string,
    route: string,
    line: ChannelHandle["speakerLine"],
    state: TranslationState["kind"] | undefined,
  ): void {
    let row = this.overview.children[index];
    if (!row) {
      row = el("div", { class: "caption-lane" }, [
        el("div", { class: "caption-lane-head" }, [
          el("strong", {}, [label]),
          el("span", { class: "caption-lane-meta" }, [route]),
        ]),
        el("div", { dir: "auto" }),
      ]);
      this.overview.append(row);
    } else {
      const meta = row.querySelector(".caption-lane-meta");
      if (meta && meta.textContent !== route) meta.textContent = route;
    }
    const text = row.lastElementChild!;
    const live = state === "live";
    row.classList.toggle("running", live);
    const value = line?.text || (live ? "Waiting for speech…" : "—");
    const style = !line ? "placeholder" : live && !line.isFinal ? "open" : "final";
    if (text.className !== style || text.textContent !== value) {
      text.className = style;
      text.textContent = value;
      text.scrollTop = text.scrollHeight;
    }
  }

  private reconcileCaptions(): void {
    // The well is as many rows tall as Settings' "Caption lines on screen" —
    // the one number the console already had for this. A height of its own
    // here left Settings saying 12 over a well showing 6.
    // Through a session it is the count as it stood at Go Live
    // (store.captionRows), which is the one the caption buffer was built with.
    const rows = String(this.store.captionRows);
    if (this.captions.style.getPropertyValue("--caption-rows") !== rows) {
      this.captions.style.setProperty("--caption-rows", rows);
    }
    const selected = this.captionSelection();
    const feed = selected ?? this.store.channel ?? undefined;
    if (feed !== this.historyFeed) {
      this.historyFeed = feed;
      this.captions.replaceChildren();
      this.lineNodes.clear();
    }
    const lines = feed?.captions.lines ?? [];
    if (lines.length === 0) {
      // "Waiting for speech" is only true once a session is running; while
      // idle it read as a stall. Say what's actually true in each state.
      const placeholderText = feed?.isActive
        ? "Waiting for speech…"
        : "Captions appear here once you go live.";
      const existing = this.lineNodes.get(-1);
      if (existing) {
        if (existing.textContent !== placeholderText) existing.textContent = placeholderText;
        return;
      }
      this.captions.replaceChildren();
      this.lineNodes.clear();
      // Placeholder, not an open phrase: the ember caret is reserved for
      // words actually arriving, so the empty state must not carry it.
      const placeholder = el("div", { class: "placeholder" }, [placeholderText]);
      this.lineNodes.set(-1, placeholder);
      this.captions.append(placeholder);
      return;
    }
    if (this.lineNodes.has(-1)) {
      this.captions.replaceChildren();
      this.lineNodes.clear();
    }

    const nearBottom =
      this.captions.scrollHeight - this.captions.scrollTop - this.captions.clientHeight < 40;
    const seen = new Set<number>();
    for (const line of lines) {
      seen.add(line.id);
      let node = this.lineNodes.get(line.id);
      if (!node) {
        node = el("div", { dir: "auto" });
        this.lineNodes.set(line.id, node);
        this.captions.append(node);
      }
      if (node.textContent !== line.text) node.textContent = line.text;
      node.className = line.isFinal || feed?.state.kind !== "live" ? "final" : "open";
    }
    for (const [id, node] of this.lineNodes) {
      if (!seen.has(id)) {
        node.remove();
        this.lineNodes.delete(id);
      }
    }
    if (nearBottom) this.captions.scrollTop = this.captions.scrollHeight;
  }

  unmount(): void {
    this.meter.detach();
    this.meter.onLevel = null;
    // The QR overlay is parented to document.body, NOT to root, so clearing
    // root leaves it (and its key handler) behind. Without this, every trip to
    // Settings and back would add another overlay and another listener.
    this.showQrOverlay(false);
    this.qrOverlay?.remove();
    if (this.escapeQrOverlay) {
      document.removeEventListener("keydown", this.escapeQrOverlay);
      this.escapeQrOverlay = null;
    }
    this.renderedQrUrl = null;
    this.root.replaceChildren();
    // Every cached node reference is now detached, and mount() builds fresh
    // ones. Leaving these populated means the reconcilers think their rows
    // already exist and skip rebuilding them — the feed tiles and the event
    // log come back empty after a trip to Settings and back.
    this.lineNodes.clear();
    this.captionFeeds = [];
    this.selectedCaptionLanguage = null;
    this.historyFeed = undefined;
    this.feedRows.length = 0;
    this.emptyRow = null;
    this.lastRenderedSeq = -1;
    // A fresh mount opens on the live log; an answer still on its way belongs
    // to nodes that are gone.
    this.pastRequest += 1;
    this.pastView = "live";
    this.pastListFailed = false;
  }
}
