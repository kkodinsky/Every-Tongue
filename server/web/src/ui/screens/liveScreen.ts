import { resolveDevice } from "../../channel/audioDevices";
import { azureSourceName, azureTargetName } from "../../lib/azureLanguages";
import { geminiTargetName } from "../../lib/geminiLive";
import { joinQrElement, joinUrl } from "../../lib/joinQr";
import { outputName } from "../../lib/languages";
import { DBFS_FLOOR } from "../../lib/audioMath";
import { GATE_FLOOR_MAX_DB, GATE_FLOOR_MIN_DB } from "../../lib/noiseGate";
import { formatOutputSpec } from "../../lib/outputChannels";
import type { TranslationState } from "../../lib/stateMachine";
import { clockTime, el, formatElapsed } from "../dom";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// The operating surface. Built once; `update` patches state in place. The
/// caption list is reconciled by line id so it never gets rebuilt out from
/// under a scroll.
///
/// Laid out as an instrument rather than a dashboard: a status band that must
/// read from across a dim booth, a signal row that answers "is audio moving?",
/// per-feed tiles, and captions. Nothing below the band is allowed to compete
/// with it visually.
///
/// A feed is "flowing" if it has spoken within this many seconds. Long enough
/// to survive a natural pause between sentences, short enough that a genuinely
/// dead output is obvious before anyone in the congregation notices.
const FLOWING_WINDOW_S = 30;

interface FeedView {
  name: string;
  channel: string;
  stateWord: string;
  cls: string;
  count: string;
}

export class LiveScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private band!: HTMLElement;
  private tally!: HTMLElement;
  private configuredView!: HTMLElement;
  private unconfiguredView!: HTMLElement;
  private bandListeners!: HTMLElement;
  private inputLine!: HTMLElement;
  private engineLine!: HTMLElement;
  private keyLine!: HTMLElement;
  private elapsed!: HTMLElement;
  private routeSummary!: HTMLElement;
  private bandError!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private captions!: HTMLElement;
  private holdButton!: HTMLButtonElement;
  private volume!: HTMLInputElement;
  private gateSlider!: HTMLInputElement;
  private gateReadout!: HTMLElement;
  private goLiveButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private liveControls!: HTMLElement;
  private bandControls!: HTMLElement;
  private feedList!: HTMLElement;
  private outState!: HTMLElement;
  private outStateText!: HTMLElement;
  private outDetail!: HTMLElement;
  private routeTable!: HTMLElement;
  private logList!: HTMLElement;
  private listenerCard!: HTMLElement;
  private listenerCode!: HTMLElement;
  private listenerCount!: HTMLElement;
  private listenerHint!: HTMLElement;
  private listenerQr!: HTMLElement;
  private listenerEnlarge!: HTMLButtonElement;
  private qrOverlay!: HTMLElement;
  private qrOverlayCode!: HTMLElement;
  private qrOverlayArt!: HTMLElement;
  /// The URL the rendered QR encodes, so an unchanged room does not re-encode
  /// on every tick of the elapsed clock.
  private renderedQrUrl: string | null = null;
  private escapeQrOverlay: ((e: KeyboardEvent) => void) | null = null;
  private emptyRow: HTMLElement | null = null;
  private lastRenderedSeq = -1;
  private readonly lineNodes = new Map<number, HTMLElement>();
  private readonly feedRows: {
    row: HTMLElement;
    name: HTMLElement;
    channel: HTMLElement;
    state: HTMLElement;
    count: HTMLElement;
  }[] = [];

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;

    // The tally is a physical light: a solid block with the state word on it,
    // readable from across the booth. The transport (Go Live / End Session)
    // shares the strip so the one control that matters lives on the one thing
    // the operator actually watches.
    this.tally = el("div", { class: "tally idle" }, ["Standby"]);
    this.elapsed = el("div", { class: "elapsed" }, ["00:00"]);
    this.routeSummary = el("div", { class: "route-summary" }, []);
    this.bandListeners = el("div", { class: "band-listeners" }, []);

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
      this.bandListeners,
      this.bandControls,
      this.bandError,
    ]);

    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });
    this.outStateText = el("span", {}, ["—"]);
    this.outState = el("div", { class: "outstate" }, [
      el("span", { class: "dot" }),
      this.outStateText,
    ]);
    this.outDetail = el("div", { class: "outdetail" }, [""]);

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
        const v = Number((e.target as HTMLInputElement).value);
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
      "Sound below the mark isn't translated. Set it just under the speaker's quietest level.",
    ]);

    this.volume = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: this.store.volume,
      oninput: (e) => this.store.setVolume(Number((e.target as HTMLInputElement).value)),
    });
    // Same row grammar as the gate fader: label · fader. Live-only.
    this.liveControls = el("div", { class: "gate-row fader-row" }, [
      el("span", { class: "microlabel" }, ["Volume"]),
      this.volume,
    ]);

    this.feedList = el("div", { class: "feed-list" });
    this.captions = el("div", { class: "captions" });
    this.inputLine = el("div", { class: "mono-line" }, [""]);
    this.engineLine = el("div", { class: "engine-line" }, [""]);
    // Whose account this session bills to. Reporting, not configuration — the
    // booth can read it mid-service without opening Settings, and a console two
    // people set up can't quietly run on the wrong one.
    this.keyLine = el("div", { class: "key-line" }, [""]);

    // Listener streaming. Reporting, not configuration — enabling it lives in
    // Settings, because a control that can cut phones off mid-service does not
    // belong on the operating surface. The code has to carry across a room, so
    // it gets the largest type on the screen after the status band.
    this.listenerCode = el("div", { class: "listener-code" }, ["------"]);
    this.listenerCount = el("div", { class: "listener-count" }, ["—"]);
    this.listenerHint = el("div", { class: "hint" }, [""]);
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
        el("div", {}, [this.listenerCode, this.listenerHint, this.listenerEnlarge]),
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
    this.qrOverlay = el(
      "div",
      { class: "qr-overlay", onclick: () => this.showQrOverlay(false) },
      [
        el("div", { class: "qr-overlay-inner" }, [
          this.qrOverlayArt,
          this.qrOverlayCode,
          el("div", { class: "qr-overlay-hint" }, [
            "Scan, or open listen.html and enter the code · click to close",
          ]),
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

    // The instrument rail: the whole signal path compressed into one dense
    // strip — INPUT · ENGINE · OUTPUT · LISTENERS in signal order. It
    // supports the loom above it; nothing here competes with the words.
    const inputSection = el("div", { class: "chassis-section sec-input" }, [
      el("span", { class: "silkscreen" }, ["Input"]),
      el("div", { class: "well meter-well" }, [this.canvas, ruler]),
      gateRow,
      gateHint,
    ]);

    const engineSection = el("div", { class: "chassis-section sec-engine" }, [
      el("span", { class: "silkscreen" }, ["Engine"]),
      this.engineLine,
      this.keyLine,
      this.feedList,
    ]);

    const outputSection = el("div", { class: "chassis-section sec-output" }, [
      el("span", { class: "silkscreen" }, ["Output"]),
      this.outState,
      this.outDetail,
      this.liveControls,
    ]);

    const listenerSection = el("div", { class: "chassis-section sec-listeners" }, [
      this.listenerCard,
    ]);

    const signalChain = el("div", { class: "chassis chassis-row signal-chain" }, [
      inputSection,
      engineSection,
      outputSection,
      listenerSection,
    ]);

    // Routing is pre-service reading, not mid-service operating: the
    // read-only route table and device line fold away under the rail.
    const routingDetails = el("details", { class: "routing-details" }, [
      el("summary", { class: "silkscreen" }, ["Routing & devices"]),
      el("div", { class: "routing-body" }, [this.inputLine, this.routeTable]),
    ]);

    // THE LOOM — the words are the interface. Full width directly under the
    // status band, the largest region on the screen. The operator's job is
    // confirmed by watching the words flow — meters support, they don't
    // headline.
    // The well is recessed into a chassis panel, same anatomy as the meter in
    // INPUT — the stamp is printed on the machine face, never on bare ground.
    const captionsBlock = el("div", { class: "chassis chassis-section display-block loom-block" }, [
      el("span", { class: "silkscreen" }, ["Captions"]),
      el("div", { class: "well captions-well" }, [this.captions]),
    ]);

    const logBlock = el("div", { class: "chassis chassis-section display-block" }, [
      el("div", { class: "log-head" }, [
        el("span", { class: "silkscreen" }, ["Event log"]),
        el(
          "button",
          {
            class: "subtle",
            onclick: () => {
              this.store.errorLog.clear();
              this.store.emit();
            },
          },
          ["Clear"],
        ),
      ]),
      el("div", { class: "well log-well" }, [this.logList]),
    ]);

    this.configuredView = el("div", {}, [
      this.band,
      captionsBlock,
      signalChain,
      routingDetails,
      logBlock,
    ]);

    // First run teaches the setup order instead of just pointing at Settings.
    // The steps are numbered because the order matters: nothing works without
    // the token, and the test tone is only meaningful once devices are picked.
    this.unconfiguredView = el("div", { class: "chassis chassis-section setup-card" }, [
      el("h2", {}, ["Not set up yet"]),
      el("ol", { class: "setup-steps" }, [
        el("li", {}, [
          el("b", {}, ["Save the operator token"]),
          " — get it from whoever runs the server. Nothing connects without it.",
        ]),
        el("li", {}, [
          el("b", {}, ["Choose engine and languages"]),
          " — what the speaker speaks, what the listeners hear.",
        ]),
        el("li", {}, [
          el("b", {}, ["Pick audio devices and run the test tone"]),
          " — the soundboard feed in, the transmitter out.",
        ]),
      ]),
      el("button", { onclick: () => this.store.navigate("settings") }, [
        "Open Settings →",
      ]),
    ]);

    root.append(this.configuredView, this.unconfiguredView);
    this.update();
  }

  /// Honest gaps, per the console's own rule: when listener streaming is off,
  /// or on but not yet live, say which — never show a dash that could be read
  /// as "nobody is listening" when the room was never opened.
  private updateListeners(enabled: boolean, active: boolean): void {
    this.listenerCard.style.display = enabled ? "" : "none";
    if (!enabled) {
      this.bandListeners.textContent = "";
      return;
    }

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
    this.listenerHint.textContent = room
      ? `${location.host}/listen.html — or scan, then enter ${room}`
      : active
        ? "opening…"
        : fixed
          ? `Permanent code — the QR keeps working. The room opens when you go live.`
          : "The room opens when you go live.";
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
    const url = joinUrl(location.href, room);
    if (url === this.renderedQrUrl) return;
    this.renderedQrUrl = url;

    const svg = joinQrElement(url);
    // Fall back to the code alone rather than an empty box: the code always
    // works, and a blank plate would read as a broken feature.
    if (!svg) {
      this.listenerQr.style.display = "none";
      this.listenerEnlarge.style.display = "none";
      return;
    }
    this.listenerQr.replaceChildren(svg);
    const big = joinQrElement(url);
    if (big) this.qrOverlayArt.replaceChildren(big);
    this.qrOverlayCode.textContent = room;
  }

  private showQrOverlay(visible: boolean): void {
    this.qrOverlay.style.display = visible ? "" : "none";
  }

  update(): void {
    const { channel, settings } = this.store;
    const configured = settings.token !== null;
    this.unconfiguredView.style.display = configured ? "none" : "";
    this.configuredView.style.display = configured ? "" : "none";
    if (!configured) return;

    const active = channel?.isActive ?? false;
    // The transport is one physical slot: Go Live armed while idle, End
    // Session (plus Hold) while running.
    this.goLiveButton.style.display = active ? "none" : "";
    this.holdButton.style.display = active ? "" : "none";
    this.stopButton.style.display = active ? "" : "none";
    this.liveControls.style.display = active ? "" : "none";

    this.applyStatus(channel?.state ?? { kind: "idle" }, channel?.isRotating ?? false);

    this.elapsed.textContent = formatElapsed(
      this.store.liveSinceMs ? Date.now() - this.store.liveSinceMs : 0,
    );
    // On failure the whole strip changes state, not a corner of it.
    const failed = channel?.state.kind === "failed";
    this.band.className = `statusband${active ? "" : " state-idle"}${failed ? " failed" : ""}`;

    const engineNames: Record<string, string> = {
      openai: "OpenAI Realtime",
      azure: "Azure Speech",
      gemini: "Gemini Live",
    };
    this.engineLine.textContent = engineNames[settings.engine] ?? settings.engine;

    // Azure has no bring-your-own-key path, so claiming a key source there
    // would be a readout that reports nothing.
    const keyStore =
      settings.engine === "gemini"
        ? settings.geminiKeys
        : settings.engine === "openai"
          ? settings.openaiKeys
          : null;
    this.keyLine.style.display = keyStore ? "" : "none";
    if (keyStore) this.keyLine.textContent = `KEY · ${keyStore.activeName()}`;

    this.routeSummary.replaceChildren(
      el("span", {}, [`source `, el("b", {}, [this.sourceLabel()])]),
      el("br", {}),
      el("span", {}, [`targets `, el("b", {}, [this.describeTargets()])]),
    );

    this.holdButton.textContent = channel?.state.kind === "holding" ? "Resume" : "Hold";

    this.updateListeners(settings.listenersEnabled, active);

    // Why it stopped, next to the fact that it stopped. The event log carries
    // it too, but on a narrow screen the rail is a long scroll away.
    const error = channel?.state.kind === "failed" ? channel.lastError : null;
    this.bandError.textContent = error ?? "";
    this.bandError.style.display = error ? "" : "none";

    // The meter follows whichever stream is current — the idle preview or the
    // live capture. Both engines now hand us a stream, so it never goes blank
    // mid-service the way it did while Azure owned the microphone.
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

    this.applyOutputTelemetry();
    this.reconcileFeeds();
    this.reconcileRoute();
    this.reconcileCaptions();
    this.reconcileLog();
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
    this.inputLine.textContent = `${this.deviceLabel(input.deviceId, devices?.inputs)} · ${channel}`;

    const rows: [string, string][] = [
      ["In", this.deviceLabel(input.deviceId, devices?.inputs)],
      ["In ch", channel],
      ["Out", this.deviceLabel(output.deviceId, devices?.outputs)],
      ["Audio", this.store.outputState],
      ...this.describeFeeds().map(
        (feed): [string, string] => [feed.name, feed.channel],
      ),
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

  private applyStatus(state: TranslationState, rotating: boolean): void {
    const rot = rotating ? " · refreshing" : "";
    const map: Record<string, [string, string]> = {
      idle: ["idle", "Standby"],
      fetchingSecret: ["warn", "Connecting"],
      connecting: ["warn", "Connecting"],
      live: ["live", `On air${rot}`],
      holding: ["warn", `On hold${rot}`],
      reconnecting: ["warn", `Reconnecting ${(state as { attempt?: number }).attempt}`],
      failed: ["danger", "Failed"],
    };
    const [cls, label] = map[state.kind] ?? ["idle", "Standby"];
    this.tally.className = `tally ${cls}`;
    this.tally.textContent = label;
  }

  /// Is translated audio actually being spoken? Captions can look perfectly
  /// healthy while the room hears nothing, which is exactly how a silent
  /// service went undiagnosed — so this is measured separately and shown
  /// whether or not anything is wrong.
  private applyOutputTelemetry(): void {
    const channels = this.store.channels;
    const supported = channels.some((c) => c.utterancesSpoken !== undefined);

    if (channels.length === 0) {
      this.outState.className = "outstate";
      this.outStateText.textContent = "Standby";
      this.outDetail.textContent = "audio starts on Go Live";
      return;
    }
    if (!supported) {
      // The OpenAI engine streams continuously; there are no utterances to
      // count. An honest dash beats an invented zero.
      this.outState.className = "outstate";
      this.outStateText.textContent = "streaming";
      this.outDetail.textContent = "no utterance data on this engine";
      return;
    }

    const spoken = channels.reduce((n, c) => n + (c.utterancesSpoken ?? 0), 0);
    const stamps = channels
      .map((c) => c.lastUtteranceAtMs)
      .filter((t): t is number => typeof t === "number");
    const last = stamps.length > 0 ? Math.max(...stamps) : null;
    const ageS = last === null ? null : (Date.now() - last) / 1000;
    const flowing = ageS !== null && ageS < FLOWING_WINDOW_S;

    this.outState.className = `outstate ${flowing ? "ok" : "warn"}`;
    this.outStateText.textContent = flowing ? "Flowing" : "Silent";
    this.outDetail.textContent = `${spoken} spoken · ${
      ageS === null ? "none yet" : `last ${Math.round(ageS)}s ago`
    }`;
  }

  private sourceLabel(): string {
    const s = this.store.settings;
    return s.engine === "azure" ? azureSourceName(s.azureSource) : "auto-detected";
  }

  /// What the listeners get: the single OpenAI target, or every enabled
  /// Azure/Gemini feed ("English + Russian").
  private describeTargets(): string {
    const s = this.store.settings;
    if (s.engine !== "azure" && s.engine !== "gemini") return outputName(s.targetLanguage);
    const nameFor = s.engine === "azure" ? azureTargetName : geminiTargetName;
    const names = s.channelSlots
      .filter((slot) => slot.enabled)
      .map((slot) => nameFor(slot.targetLanguage));
    return names.join(" + ") || nameFor(s.targetLanguage);
  }

  /// One tile per feed, shown even for a single feed: the tile carries the
  /// output channel and per-feed telemetry that the status band doesn't. While
  /// idle it describes the *configured* feeds, so routing can be confirmed
  /// before going live rather than discovered during the service.
  private describeFeeds(): FeedView[] {
    const s = this.store.settings;
    const channels = this.store.channels;

    // Each engine names its own languages — a Gemini/OpenAI code that Azure
    // doesn't know must not surface as a bare code.
    const nameFor =
      s.engine === "gemini" ? geminiTargetName : s.engine === "azure" ? azureTargetName : outputName;

    const multiFeed = s.engine === "azure" || s.engine === "gemini";
    if (channels.length > 0) {
      const slots = multiFeed ? s.channelSlots.filter((slot) => slot.enabled) : [];
      return channels.map((channel, i) => {
        const spoken = channel.utterancesSpoken;
        const kind = channel.state.kind;
        return {
          name: nameFor(channel.targetLanguage),
          channel: formatOutputSpec(slots[i]?.output ?? "device"),
          stateWord: kind === "live" ? "live" : kind,
          // A dead feed must not read as merely cautious.
          cls: kind === "live" ? "ok" : kind === "failed" ? "bad" : "warn",
          count: spoken === undefined ? "—" : `${spoken} utt`,
        };
      });
    }

    const slots = multiFeed ? s.channelSlots.filter((slot) => slot.enabled) : [];
    if (slots.length === 0) {
      return [
        {
          name: outputName(s.targetLanguage),
          channel: formatOutputSpec("device"),
          stateWord: "standby",
          cls: "",
          count: "—",
        },
      ];
    }
    return slots.map((slot) => ({
      name: nameFor(slot.targetLanguage),
      channel: formatOutputSpec(slot.output),
      stateWord: "standby",
      cls: "",
      count: "—",
    }));
  }

  private reconcileFeeds(): void {
    const feeds = this.describeFeeds();

    while (this.feedRows.length < feeds.length) {
      const name = el("span", { class: "feed-name" }, [""]);
      const channel = el("span", { class: "feed-chan" }, [""]);
      const state = el("span", { class: "feed-state" }, [el("span", { class: "dot" }), ""]);
      const count = el("span", { class: "feed-count" }, [""]);
      const row = el("div", { class: "feed-row" }, [
        el("div", { class: "feed-head" }, [name, channel]),
        el("div", { class: "feed-foot" }, [state, count]),
      ]);
      this.feedRows.push({ row, name, channel, state, count });
      this.feedList.append(row);
    }
    while (this.feedRows.length > feeds.length) {
      this.feedRows.pop()?.row.remove();
    }

    feeds.forEach((feed, i) => {
      const refs = this.feedRows[i]!;
      if (refs.name.textContent !== feed.name) refs.name.textContent = feed.name;
      if (refs.channel.textContent !== feed.channel) refs.channel.textContent = feed.channel;
      // The dot is the first child; only the trailing text node changes.
      const label = refs.state.lastChild;
      if (label && label.textContent !== feed.stateWord) label.textContent = feed.stateWord;
      if (refs.count.textContent !== feed.count) refs.count.textContent = feed.count;
      refs.row.className = `feed-row ${feed.cls}`.trim();
    });
  }

  private reconcileCaptions(): void {
    const lines = this.store.channel?.captions.lines ?? [];
    if (lines.length === 0) {
      // "Waiting for speech" is only true once a session is running; while
      // idle it read as a stall. Say what's actually true in each state.
      const placeholderText = this.store.channel?.isActive
        ? "Waiting for speech…"
        : "Captions appear here once you go live.";
      const existing = this.lineNodes.get(-1);
      if (existing) {
        if (existing.textContent !== placeholderText) existing.textContent = placeholderText;
        return;
      }
      this.captions.replaceChildren();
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
        node = el("div", {});
        this.lineNodes.set(line.id, node);
        this.captions.append(node);
      }
      if (node.textContent !== line.text) node.textContent = line.text;
      node.className = line.isFinal ? "final" : "open";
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
    // The QR overlay is parented to document.body, NOT to root, so clearing
    // root leaves it (and its key handler) behind. Without this, every trip to
    // Settings and back would add another overlay and another listener.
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
    this.feedRows.length = 0;
    this.emptyRow = null;
    this.lastRenderedSeq = -1;
  }
}
