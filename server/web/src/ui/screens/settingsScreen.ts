import { channelOptions, resolveDevice, type AudioDeviceInfo } from "../../channel/audioDevices";
import { OUTPUT_LANGUAGES } from "../../lib/languages";
import { el } from "../dom";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// Pre-service setup, and the first-run landing (a saved token is required
/// before Live/Diagnostics are reachable). Device changes are disabled while a
/// session is live because swapping the device mid-session would force a
/// reconnect; a language change simply applies on the next Go Live.
export class SettingsScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private audioCard!: HTMLElement;
  private inputSelect!: HTMLSelectElement;
  private channelField!: HTMLElement;
  private channelSelect!: HTMLSelectElement;
  private outputSelect!: HTMLSelectElement;
  private missingBanner!: HTMLElement;
  private deviceErrorBanner!: HTMLElement;
  private deviceFields!: HTMLElement;
  private liveNote!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private languageSelect!: HTMLSelectElement;
  private engineSelect!: HTMLSelectElement;
  private engineHint!: HTMLElement;
  private voiceField!: HTMLElement;
  private voiceSelect!: HTMLSelectElement;
  private tokenValue!: HTMLElement;
  private volumeInput!: HTMLInputElement;
  private lineCountInput!: HTMLInputElement;

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;
    const s = this.store.settings;

    this.inputSelect = el("select", {
      onchange: (e) => {
        void this.store.setInputDevice((e.target as HTMLSelectElement).value || null);
      },
    });
    this.channelSelect = el("select", {
      onchange: (e) => {
        const value = (e.target as HTMLSelectElement).value;
        this.store.setInputChannel(value === "" ? null : Number(value));
      },
    });
    this.channelField = el("div", { class: "field" }, [
      el("label", {}, ["Input channel"]),
      this.channelSelect,
      el("label", { class: "hint" }, ["Pick the channel the board's aux send lands on."]),
    ]);
    this.outputSelect = el("select", {
      onchange: (e) => {
        s.outputDeviceId = (e.target as HTMLSelectElement).value || null;
      },
    });
    this.missingBanner = el("div", { class: "banner warn" });
    this.deviceErrorBanner = el("div", { class: "banner danger" });
    this.liveNote = el("div", { class: "banner warn" }, [
      "A session is live — device changes apply after you Stop and go live again.",
    ]);
    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });

    this.deviceFields = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, ["Input — from the soundboard"]), this.inputSelect]),
      this.channelField,
      el("div", { class: "field" }, [
        el("label", {}, ["Output — to the headset transmitter"]),
        this.outputSelect,
      ]),
      el("div", { class: "field" }, [el("label", {}, ["Input level"]), this.canvas]),
    ]);

    this.audioCard = el("div", { class: "card" }, [
      el("h2", {}, ["Audio"]),
      this.deviceErrorBanner,
      this.missingBanner,
      this.liveNote,
      this.deviceFields,
      el("button", { class: "subtle", onclick: () => void this.store.loadDevices() }, [
        "↻ Refresh devices",
      ]),
    ]);

    this.languageSelect = el(
      "select",
      { onchange: (e) => (s.targetLanguage = (e.target as HTMLSelectElement).value) },
      OUTPUT_LANGUAGES.map((l) =>
        el("option", { value: l.code, ...(l.code === s.targetLanguage ? { selected: true } : {}) }, [
          l.name,
        ]),
      ),
    );

    this.engineSelect = el(
      "select",
      {
        onchange: (e) => {
          s.engine = (e.target as HTMLSelectElement).value === "cascade" ? "cascade" : "openai";
          if (s.engine === "cascade") void this.store.loadVoices();
          this.store.emit();
        },
      },
      [
        el("option", { value: "openai" }, ["OpenAI Realtime (adaptive voice)"]),
        el("option", { value: "cascade" }, ["OpenAI + ElevenLabs (fixed voice)"]),
      ],
    );
    this.engineHint = el("label", { class: "hint" }, []);
    this.voiceSelect = el("select", {
      onchange: (e) => {
        const v = (e.target as HTMLSelectElement).value;
        s.voiceId = v || null;
      },
    });
    this.voiceField = el("div", { class: "field" }, [el("label", {}, ["Voice"]), this.voiceSelect]);

    this.tokenValue = el("span", {}, []);
    const tokenInput = el("input", {
      type: "password",
      autocomplete: "off",
      placeholder: "Operator token",
    });
    const tokenCard = el("div", { class: "card" }, [
      el("h2", {}, ["Operator token"]),
      el("p", { class: "sub" }, ["Stored in this browser only."]),
      el("div", { class: "row" }, [el("div", {}, ["Current: ", this.tokenValue])]),
      el("div", { class: "field" }, [tokenInput]),
      el("div", { class: "row" }, [
        el(
          "button",
          {
            class: "primary",
            onclick: () => {
              const value = tokenInput.value.trim();
              if (!value) return;
              s.token = value;
              tokenInput.value = "";
              this.store.tokenRejected = false;
              this.store.emit();
              void this.store.loadDevices();
            },
          },
          ["Save token"],
        ),
        el(
          "button",
          {
            class: "subtle",
            onclick: () => {
              s.token = null;
              this.store.navigate("settings");
            },
          },
          ["Clear"],
        ),
      ]),
    ]);

    this.volumeInput = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: s.defaultVolume,
      oninput: (e) => this.store.setVolume(Number((e.target as HTMLInputElement).value)),
    });
    this.lineCountInput = el("input", {
      type: "number",
      min: 1,
      max: 20,
      value: s.captionLineCount,
      onchange: (e) => (s.captionLineCount = Number((e.target as HTMLInputElement).value)),
    });
    const prefsCard = el("div", { class: "card" }, [
      el("h2", {}, ["Preferences"]),
      el("div", { class: "field" }, [el("label", {}, ["Default output volume"]), this.volumeInput]),
      el("div", { class: "field" }, [
        el("label", {}, ["Caption lines on screen"]),
        this.lineCountInput,
      ]),
    ]);

    root.append(
      el("div", { class: "card" }, [
        el("h2", {}, ["Translation"]),
        el("div", { class: "field" }, [
          el("label", {}, ["Listeners hear"]),
          this.languageSelect,
          el("label", { class: "hint" }, ["Speaker's language is detected automatically."]),
        ]),
        el("div", { class: "field" }, [el("label", {}, ["Engine"]), this.engineSelect, this.engineHint]),
        this.voiceField,
      ]),
      this.audioCard,
      prefsCard,
      tokenCard,
    );
    this.update();
  }

  update(): void {
    const s = this.store.settings;
    const active = this.store.channel?.isActive ?? false;
    this.tokenValue.textContent = s.token ? "set ✓" : "not set";

    // Engine + voice.
    this.engineSelect.value = s.engine;
    this.engineSelect.disabled = active;
    this.engineHint.textContent =
      s.engine === "cascade"
        ? "One fixed voice, no gender flipping. Chunked (~2–4s behind)."
        : "Lowest latency, but the voice mimics the speaker and can shift.";
    this.voiceField.style.display = s.engine === "cascade" ? "" : "none";
    if (s.engine === "cascade") {
      const desired = [
        { value: "", label: "Default voice" },
        ...this.store.voices.map((v) => ({ value: v.id, label: v.name })),
      ];
      const current = Array.from(this.voiceSelect.options).map((o) => o.value).join("|");
      if (current !== desired.map((d) => d.value).join("|")) {
        this.voiceSelect.replaceChildren(
          ...desired.map((d) => el("option", { value: d.value }, [d.label])),
        );
      }
      this.voiceSelect.value = s.voiceId ?? "";
      this.voiceSelect.disabled = active;
    }

    // The Audio card is always visible so the operator can always retry; the
    // device error and the pickers swap depending on whether access succeeded.
    const hasDevices = this.store.devices !== null;
    this.deviceErrorBanner.style.display = this.store.deviceError ? "" : "none";
    this.deviceErrorBanner.textContent = this.store.deviceError ?? "";
    this.deviceFields.style.display = hasDevices ? "" : "none";
    this.missingBanner.style.display = "none";
    this.liveNote.style.display = "none";
    if (this.store.devices) {
      this.fillDevices(this.inputSelect, this.store.devices.inputs, s.inputDeviceId);
      this.fillDevices(this.outputSelect, this.store.devices.outputs, s.outputDeviceId);
      const input = resolveDevice(s.inputDeviceId, this.store.devices.inputs);
      const output = resolveDevice(s.outputDeviceId, this.store.devices.outputs);
      const missing = input.missing || output.missing;
      this.missingBanner.style.display = missing ? "" : "none";
      this.missingBanner.textContent = missing
        ? `A previously chosen ${input.missing ? "input" : "output"} device isn't connected. Check the USB interface, then Refresh.`
        : "";
      this.liveNote.style.display = active ? "" : "none";
      this.inputSelect.disabled = active;
      this.outputSelect.disabled = active;

      // The channel picker only earns its place on a multi-channel interface.
      const count = this.store.inputChannelCount;
      this.channelField.style.display = count > 1 ? "" : "none";
      const options = channelOptions(count);
      const current = Array.from(this.channelSelect.options).map((o) => o.value).join("|");
      if (current !== options.map((o) => o.value).join("|")) {
        this.channelSelect.replaceChildren(
          ...options.map((o) => el("option", { value: o.value }, [o.label])),
        );
      }
      this.channelSelect.value = s.inputChannel === null ? "" : String(s.inputChannel);
      this.channelSelect.disabled = active;
    }

    if (this.store.inputStream && !active) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.detach();
  }

  private fillDevices(
    select: HTMLSelectElement,
    devices: AudioDeviceInfo[],
    selected: string | null,
  ): void {
    const desired = [
      { value: "", label: "System default" },
      ...devices.map((d) => ({ value: d.deviceId, label: d.label })),
    ];
    const current = Array.from(select.options).map((o) => `${o.value} ${o.text}`).join("|");
    const next = desired.map((d) => `${d.value} ${d.label}`).join("|");
    if (current !== next) {
      select.replaceChildren(
        ...desired.map((d) => el("option", { value: d.value }, [d.label])),
      );
    }
    select.value = selected ?? "";
  }

  unmount(): void {
    this.meter.detach();
    this.root.replaceChildren();
  }
}
