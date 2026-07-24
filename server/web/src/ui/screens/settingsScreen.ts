import { channelOptions, resolveDevice, type AudioDeviceInfo } from "../../channel/audioDevices";
import { AZURE_SOURCES, AZURE_TARGETS, azureVoicesFor, resolveAzureVoice } from "../../lib/azureLanguages";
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
  private sourceField!: HTMLElement;
  private sourceSelect!: HTMLSelectElement;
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

    // Options are rebuilt in update() because the target set depends on engine
    // (OpenAI's 13 vs Azure's set, which adds Ukrainian/Nordic).
    this.languageSelect = el("select", {
      onchange: (e) => {
        s.targetLanguage = (e.target as HTMLSelectElement).value;
        this.store.emit();
      },
    });

    this.engineSelect = el(
      "select",
      {
        onchange: (e) => {
          s.engine = (e.target as HTMLSelectElement).value === "azure" ? "azure" : "openai";
          this.store.emit();
        },
      },
      [
        el("option", { value: "openai" }, ["OpenAI Realtime (sounds like speaker)"]),
        el("option", { value: "azure" }, ["Azure (fixed voice · Ukrainian/Nordic)"]),
      ],
    );
    this.engineHint = el("label", { class: "hint" }, []);

    this.sourceSelect = el(
      "select",
      { onchange: (e) => (s.azureSource = (e.target as HTMLSelectElement).value) },
      AZURE_SOURCES.map((l) => el("option", { value: l.code }, [l.name])),
    );
    this.sourceField = el("div", { class: "field" }, [
      el("label", {}, ["Speaker's language (Azure)"]),
      this.sourceSelect,
    ]);

    // Voice options are rebuilt in update() from the selected target language.
    this.voiceSelect = el("select", {
      onchange: (e) => {
        s.azureVoice = (e.target as HTMLSelectElement).value || null;
        this.store.emit();
      },
    });
    this.voiceField = el("div", { class: "field" }, [
      el("label", {}, ["Voice (Azure)"]),
      this.voiceSelect,
      el("label", { class: "hint" }, ["Fixed — pick one, it never changes mid-service."]),
    ]);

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
        el("div", { class: "field" }, [el("label", {}, ["Engine"]), this.engineSelect, this.engineHint]),
        el("div", { class: "field" }, [el("label", {}, ["Listeners hear"]), this.languageSelect]),
        this.sourceField,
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

    // Engine, and the engine-dependent target list + Azure source picker.
    this.engineSelect.value = s.engine;
    this.engineSelect.disabled = active;
    this.engineHint.textContent =
      s.engine === "azure"
        ? "Fixed voice (won't sound like the speaker), but real-time and can output Ukrainian/Nordic."
        : "Sounds like the speaker and lowest latency, but the voice can shift/gender-flip.";

    const targets = s.engine === "azure" ? AZURE_TARGETS : OUTPUT_LANGUAGES;
    const wantCodes = targets.map((t) => t.code).join("|");
    if (this.languageSelect.dataset.codes !== wantCodes) {
      this.languageSelect.dataset.codes = wantCodes;
      this.languageSelect.replaceChildren(
        ...targets.map((t) => el("option", { value: t.code }, [t.name])),
      );
      // Keep a valid selection when the list changes under the engine switch.
      if (!targets.some((t) => t.code === s.targetLanguage)) {
        s.targetLanguage = targets[0]!.code;
      }
    }
    this.languageSelect.value = s.targetLanguage;
    this.languageSelect.disabled = active;

    this.sourceField.style.display = s.engine === "azure" ? "" : "none";
    this.sourceSelect.value = s.azureSource;
    this.sourceSelect.disabled = active;

    // Voice picker: only for Azure, options scoped to the chosen target language.
    this.voiceField.style.display = s.engine === "azure" ? "" : "none";
    if (s.engine === "azure") {
      const voices = azureVoicesFor(s.targetLanguage);
      const wantVoiceCodes = voices.map((v) => v.id).join("|");
      if (this.voiceSelect.dataset.codes !== wantVoiceCodes) {
        this.voiceSelect.dataset.codes = wantVoiceCodes;
        this.voiceSelect.replaceChildren(
          ...voices.map((v) => el("option", { value: v.id }, [v.label])),
        );
      }
      // Reflect the effective voice (saved pick if valid, else the default).
      this.voiceSelect.value = resolveAzureVoice(s.targetLanguage, s.azureVoice);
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
