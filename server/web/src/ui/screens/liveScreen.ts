import { azureTargetName } from "../../lib/azureLanguages";
import { outputName } from "../../lib/languages";
import { formatOutputSpec } from "../../lib/outputChannels";
import type { TranslationState } from "../../lib/stateMachine";
import { el, formatElapsed } from "../dom";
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
  private pill!: HTMLElement;
  private configuredView!: HTMLElement;
  private unconfiguredView!: HTMLElement;
  private dot!: HTMLElement;
  private statusText!: HTMLElement;
  private elapsed!: HTMLElement;
  private routeSummary!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private captions!: HTMLElement;
  private holdButton!: HTMLButtonElement;
  private volume!: HTMLInputElement;
  private goLiveButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private idleControls!: HTMLElement;
  private liveControls!: HTMLElement;
  private bandControls!: HTMLElement;
  private feedList!: HTMLElement;
  private outState!: HTMLElement;
  private outStateText!: HTMLElement;
  private outDetail!: HTMLElement;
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

    this.dot = el("span", { class: "dot" });
    this.statusText = el("span", {}, ["Standby"]);
    this.pill = el("div", { class: "pill" }, [this.dot, this.statusText]);
    this.elapsed = el("div", { class: "elapsed" }, ["00:00"]);
    this.routeSummary = el("div", { class: "route-summary" }, []);

    this.holdButton = el("button", { onclick: () => this.store.toggleHold() }, ["Hold"]);
    this.stopButton = el("button", { class: "danger", onclick: () => this.store.stopLive() }, [
      "Stop",
    ]);
    this.bandControls = el("div", { class: "band-controls" }, [this.holdButton, this.stopButton]);

    this.band = el("div", { class: "statusband" }, [
      this.pill,
      this.elapsed,
      this.routeSummary,
      this.bandControls,
    ]);

    this.canvas = el("canvas", { class: "vu", width: 600, height: 30 });
    this.outStateText = el("span", {}, ["—"]);
    this.outState = el("div", { class: "outstate" }, [
      el("span", { class: "dot" }),
      this.outStateText,
    ]);
    this.outDetail = el("div", { class: "outdetail" }, [""]);

    const signalRow = el("div", { class: "signalrow" }, [
      el("div", {}, [
        el("div", { class: "signal-head" }, [
          el("span", { class: "microlabel" }, ["Input"]),
        ]),
        this.canvas,
      ]),
      el("div", {}, [
        el("div", { class: "signal-head" }, [
          el("span", { class: "microlabel" }, ["Output"]),
        ]),
        this.outState,
        this.outDetail,
      ]),
    ]);

    this.goLiveButton = el("button", { class: "primary", onclick: () => this.store.goLive() }, [
      "Go Live",
    ]);
    this.idleControls = el("div", { class: "card" }, [this.goLiveButton]);

    this.volume = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: this.store.volume,
      oninput: (e) => this.store.setVolume(Number((e.target as HTMLInputElement).value)),
    });
    this.liveControls = el("div", { class: "card" }, [
      el("div", { class: "field" }, [el("label", {}, ["Output volume"]), this.volume]),
    ]);

    this.feedList = el("div", { class: "feed-list" });
    this.captions = el("div", { class: "captions" });

    const main = el("div", {}, [
      this.feedList,
      this.idleControls,
      this.liveControls,
      el("div", { class: "card" }, [el("h2", {}, ["Captions"]), this.captions]),
    ]);

    this.configuredView = el("div", {}, [
      this.band,
      signalRow,
      el("div", { class: "livebody" }, [main]),
    ]);

    this.unconfiguredView = el("div", { class: "card" }, [
      el("h2", {}, ["Not set up yet"]),
      el("p", { class: "sub" }, ["Finish setup in Settings before going live."]),
      el("button", { class: "primary", onclick: () => this.store.navigate("settings") }, [
        "Open Settings →",
      ]),
    ]);

    root.append(this.configuredView, this.unconfiguredView);
    this.update();
  }

  update(): void {
    const { channel, settings } = this.store;
    const configured = settings.token !== null;
    this.unconfiguredView.style.display = configured ? "none" : "";
    this.configuredView.style.display = configured ? "" : "none";
    if (!configured) return;

    const active = channel?.isActive ?? false;
    this.idleControls.style.display = active ? "none" : "";
    this.liveControls.style.display = active ? "" : "none";
    this.bandControls.style.display = active ? "" : "none";

    this.applyStatus(channel?.state ?? { kind: "idle" }, channel?.isRotating ?? false);

    this.elapsed.textContent = formatElapsed(
      this.store.liveSinceMs ? Date.now() - this.store.liveSinceMs : 0,
    );
    this.band.className = `statusband${active ? "" : " state-idle"}`;

    this.routeSummary.replaceChildren(
      el("span", {}, [`source `, el("b", {}, [this.sourceLabel()])]),
      el("br", {}),
      el("span", {}, [`targets `, el("b", {}, [this.describeTargets()])]),
    );

    this.holdButton.textContent = channel?.state.kind === "holding" ? "Resume" : "Hold";

    // The meter follows whichever stream is current — the idle preview or the
    // live capture. Both engines now hand us a stream, so it never goes blank
    // mid-service the way it did while Azure owned the microphone.
    if (this.store.inputStream) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.detach();

    this.applyOutputTelemetry();
    this.reconcileFeeds();
    this.reconcileCaptions();
  }

  private applyStatus(state: TranslationState, rotating: boolean): void {
    const rot = rotating ? " · refreshing" : "";
    const map: Record<string, [string, string]> = {
      idle: ["", "Standby"],
      fetchingSecret: ["warn", "Connecting"],
      connecting: ["warn", "Connecting"],
      live: ["live", `On air${rot}`],
      holding: ["warn", `On hold${rot}`],
      reconnecting: ["warn", `Reconnecting ${(state as { attempt?: number }).attempt}`],
      failed: ["danger", "Stopped"],
    };
    const [cls, label] = map[state.kind] ?? ["", "Standby"];
    this.pill.className = `pill ${cls}`.trim();
    this.statusText.textContent = label;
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
      this.outStateText.textContent = "—";
      this.outDetail.textContent = "nothing running";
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
    return s.engine === "azure" ? s.azureSource : "auto-detected";
  }

  /// What the listeners get: the single OpenAI target, or every enabled Azure
  /// feed ("English + Russian").
  private describeTargets(): string {
    const s = this.store.settings;
    if (s.engine !== "azure") return outputName(s.targetLanguage);
    const names = s.channelSlots
      .filter((slot) => slot.enabled)
      .map((slot) => azureTargetName(slot.targetLanguage));
    return names.join(" + ") || azureTargetName(s.targetLanguage);
  }

  /// One tile per feed, shown even for a single feed: the tile carries the
  /// output channel and per-feed telemetry that the status band doesn't. While
  /// idle it describes the *configured* feeds, so routing can be confirmed
  /// before going live rather than discovered during the service.
  private describeFeeds(): FeedView[] {
    const s = this.store.settings;
    const channels = this.store.channels;

    if (channels.length > 0) {
      const slots = s.engine === "azure" ? s.channelSlots.filter((slot) => slot.enabled) : [];
      return channels.map((channel, i) => {
        const spoken = channel.utterancesSpoken;
        const live = channel.state.kind === "live";
        return {
          name: azureTargetName(channel.targetLanguage),
          channel: formatOutputSpec(slots[i]?.output ?? "device"),
          stateWord: live ? "live" : channel.state.kind,
          cls: live ? "ok" : "warn",
          count: spoken === undefined ? "—" : `${spoken} utt`,
        };
      });
    }

    const slots = s.engine === "azure" ? s.channelSlots.filter((slot) => slot.enabled) : [];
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
      name: azureTargetName(slot.targetLanguage),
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
      if (!this.lineNodes.has(-1)) {
        this.captions.replaceChildren();
        const placeholder = el("div", { class: "open" }, ["Waiting for speech…"]);
        this.lineNodes.set(-1, placeholder);
        this.captions.append(placeholder);
      }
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
    this.lineNodes.clear();
    this.root.replaceChildren();
  }
}
