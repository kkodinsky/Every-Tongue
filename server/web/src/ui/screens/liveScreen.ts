import { azureTargetName } from "../../lib/azureLanguages";
import { outputName } from "../../lib/languages";
import type { TranslationState } from "../../lib/stateMachine";
import { el, formatElapsed } from "../dom";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// The service screen. Built once; `update` patches the status pill, caption
/// list, meters, and controls. The caption list is reconciled by line id so it
/// never gets rebuilt out from under a scroll.
export class LiveScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private pill!: HTMLElement;
  private configuredView!: HTMLElement;
  private unconfiguredView!: HTMLElement;
  private dot!: HTMLElement;
  private statusText!: HTMLElement;
  private elapsed!: HTMLElement;
  private sub!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private captions!: HTMLElement;
  private holdButton!: HTMLButtonElement;
  private volume!: HTMLInputElement;
  private goLiveButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private idleControls!: HTMLElement;
  private liveControls!: HTMLElement;
  private feedList!: HTMLElement;
  private meterNote!: HTMLElement;
  private readonly lineNodes = new Map<number, HTMLElement>();
  /// Per-feed status rows, keyed by index, so a second simultaneous language is
  /// visible at a glance without rebuilding the list every tick.
  private readonly feedRows: { row: HTMLElement; name: HTMLElement; state: HTMLElement }[] = [];

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;

    this.dot = el("span", { class: "dot" });
    this.statusText = el("span", {}, ["Ready"]);
    this.elapsed = el("div", { class: "elapsed" }, ["00:00"]);
    this.sub = el("div", { class: "sub" }, [""]);
    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });
    this.meterNote = el("label", { class: "hint" }, []);
    this.captions = el("div", { class: "captions" });

    this.goLiveButton = el("button", { class: "primary", onclick: () => this.store.goLive() }, [
      "Go Live",
    ]);
    this.idleControls = el("div", {}, [this.goLiveButton]);

    this.holdButton = el("button", { onclick: () => this.store.toggleHold() }, ["Hold"]);
    this.stopButton = el("button", { class: "danger", onclick: () => this.store.stopLive() }, [
      "Stop",
    ]);
    this.volume = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: this.store.volume,
      oninput: (e) => this.store.setVolume(Number((e.target as HTMLInputElement).value)),
    });
    this.liveControls = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, ["Output volume"]), this.volume]),
      el("div", { class: "row" }, [this.holdButton, this.stopButton]),
    ]);

    this.feedList = el("div", { class: "feed-list" });

    this.configuredView = el("div", {}, [
      el("div", { class: "card" }, [
        this.elapsed,
        this.sub,
        el("div", { class: "field" }, [el("label", {}, ["Input level"]), this.canvas, this.meterNote]),
        this.idleControls,
        this.liveControls,
      ]),
      this.feedList,
      el("div", { class: "card" }, [el("h2", {}, ["Captions"]), this.captions]),
    ]);

    this.unconfiguredView = el("div", { class: "card" }, [
      el("h2", {}, ["Not set up yet"]),
      el("p", { class: "sub" }, ["Finish setup in Settings before going live."]),
      el("button", { class: "primary", onclick: () => this.store.navigate("settings") }, [
        "Open Settings →",
      ]),
    ]);

    this.pill = el("div", { class: "pill" }, [this.dot, this.statusText]);
    root.append(this.pill, this.configuredView, this.unconfiguredView);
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

    this.applyStatus(channel?.state ?? { kind: "idle" }, channel?.isRotating ?? false);

    this.elapsed.textContent = formatElapsed(
      this.store.liveSinceMs ? Date.now() - this.store.liveSinceMs : 0,
    );
    const languages = this.describeTargets();
    this.sub.textContent = active
      ? `Translating to ${languages}`
      : `Ready · listeners will hear ${languages}`;

    this.holdButton.textContent = channel?.state.kind === "holding" ? "Resume" : "Hold";

    // Meter: attach to the current input stream (preview or live). Azure's SDK
    // opens the mic itself, so there's no stream to meter once it's live —
    // say so, otherwise a flat bar reads as a broken input.
    if (this.store.inputStream) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.detach();
    const azureLive = active && settings.engine === "azure" && !this.store.inputStream;
    this.meterNote.textContent = azureLive
      ? "Azure holds the microphone while live — the level meter only works before Go Live."
      : "";

    this.reconcileFeeds();
    this.reconcileCaptions();
  }

  private applyStatus(state: TranslationState, rotating: boolean): void {
    const rot = rotating ? " · refreshing" : "";
    const map: Record<string, [string, string]> = {
      idle: ["", "Ready"],
      fetchingSecret: ["warn", "Connecting…"],
      connecting: ["warn", "Connecting…"],
      live: ["live", `Live${rot}`],
      holding: ["warn", `On hold${rot}`],
      reconnecting: ["warn", `Reconnecting (attempt ${(state as { attempt?: number }).attempt})…`],
      failed: ["danger", "Stopped"],
    };
    const [cls, label] = map[state.kind] ?? ["", "Ready"];
    this.pill.className = `pill ${cls}`.trim();
    this.statusText.textContent = label;
  }

  /// What the listeners get: the single OpenAI target, or every enabled Azure
  /// feed ("English + Russian").
  private describeTargets(): string {
    const s = this.store.settings;
    if (s.engine !== "azure") return outputName(s.targetLanguage);
    const names = s.channelSlots.filter((slot) => slot.enabled).map((slot) => azureTargetName(slot.targetLanguage));
    return names.join(" + ") || azureTargetName(s.targetLanguage);
  }

  /// Show one row per running feed, but only when there's more than one — a
  /// single feed is already described by the status pill above.
  private reconcileFeeds(): void {
    const channels = this.store.channels;
    const show = channels.length > 1;
    this.feedList.style.display = show ? "" : "none";
    if (!show) return;

    while (this.feedRows.length < channels.length) {
      const name = el("span", { class: "feed-name" }, [""]);
      const state = el("span", { class: "feed-state" }, [""]);
      const row = el("div", { class: "feed-row" }, [name, state]);
      this.feedRows.push({ row, name, state });
      this.feedList.append(row);
    }
    while (this.feedRows.length > channels.length) {
      this.feedRows.pop()?.row.remove();
    }

    channels.forEach((channel, i) => {
      const refs = this.feedRows[i]!;
      const label = azureTargetName(channel.targetLanguage);
      if (refs.name.textContent !== label) refs.name.textContent = label;
      const text = channel.state.kind === "live" ? "live" : channel.state.kind;
      if (refs.state.textContent !== text) refs.state.textContent = text;
      refs.row.className = `feed-row ${channel.state.kind === "live" ? "ok" : "warn"}`;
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
