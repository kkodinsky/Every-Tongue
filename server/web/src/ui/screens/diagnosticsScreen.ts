import { resolveDevice } from "../../channel/audioDevices";
import { azureTargetName } from "../../lib/azureLanguages";
import { outputName } from "../../lib/languages";
import { clockTime, el, formatElapsed } from "../dom";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// A persistent screen (not the old collapsible drawer, which snapped shut on
/// every re-render). Route, levels, timing, connection state, and a scrollable
/// event log so a misbehavior during a service is legible afterward.
export class DiagnosticsScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private readonly values = new Map<string, HTMLElement>();
  private logList!: HTMLElement;
  private emptyRow: HTMLElement | null = null;
  private lastRenderedSeq = -1;

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;
    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });

    const rows: [string, string][] = [
      ["route-in", "Input device"],
      ["route-out", "Output device"],
      ["output-state", "Audio output"],
      ["feeds", "Feeds"],
      ["language", "Target language"],
      ["state", "Connection"],
      ["gap", "Caption gap"],
      ["age", "Session age"],
      ["attempts", "Reconnect attempts"],
    ];
    const table = el(
      "table",
      {},
      rows.map(([key, label]) => {
        const value = el("td", {}, ["—"]);
        this.values.set(key, value);
        return el("tr", {}, [el("td", {}, [label]), value]);
      }),
    );

    this.logList = el("div", { class: "log" });

    root.append(
      el("div", { class: "card" }, [
        el("h2", {}, ["Live status"]),
        table,
        el("div", { class: "field" }, [el("label", {}, ["Input level"]), this.canvas]),
      ]),
      el("div", { class: "card" }, [
        el("div", { class: "row" }, [
          el("h2", {}, ["Event log"]),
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
        this.logList,
      ]),
    );
    this.update();
  }

  update(): void {
    const { channel, devices, settings } = this.store;
    const set = (key: string, text: string) => {
      const node = this.values.get(key);
      if (node && node.textContent !== text) node.textContent = text;
    };

    const input = resolveDevice(settings.inputDeviceId, devices?.inputs ?? []);
    const output = resolveDevice(settings.outputDeviceId, devices?.outputs ?? []);
    set("route-in", this.deviceLabel(input.deviceId, devices?.inputs));
    set("route-out", this.deviceLabel(output.deviceId, devices?.outputs));
    set("output-state", this.store.outputState);

    // Each running feed with its language and output channel assignment, so a
    // two-language service is legible at the soundboard.
    const feeds = this.store.channels;
    set(
      "feeds",
      feeds.length === 0
        ? "—"
        : feeds
            .map((c) => `${azureTargetName(c.targetLanguage)} (${c.state.kind})`)
            .join(", "),
    );
    set(
      "language",
      settings.engine === "azure"
        ? settings.channelSlots
            .filter((slot) => slot.enabled)
            .map((slot) => `${azureTargetName(slot.targetLanguage)} → ${slot.output}`)
            .join(", ")
        : outputName(settings.targetLanguage),
    );

    const state = channel?.state;
    set(
      "state",
      state
        ? state.kind + (channel?.isRotating ? " (rotating)" : "")
        : "idle",
    );
    set("gap", channel?.captionGapS == null ? "—" : `${channel.captionGapS.toFixed(2)} s`);
    set("age", channel?.sessionAgeS == null ? "—" : formatElapsed(channel.sessionAgeS * 1000));
    set(
      "attempts",
      state?.kind === "reconnecting" ? String(state.attempt) : "—",
    );

    if (this.store.inputStream) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.detach();

    this.reconcileLog();
  }

  private deviceLabel(id: string | null, devices?: { deviceId: string; label: string }[]): string {
    if (id === null) return "System default";
    return devices?.find((d) => d.deviceId === id)?.label ?? id;
  }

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

  unmount(): void {
    this.meter.detach();
    this.root.replaceChildren();
  }
}
