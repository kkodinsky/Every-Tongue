import { channelOptions, resolveDevice, type AudioDeviceInfo } from "../../channel/audioDevices";
import { DBFS_FLOOR } from "../../lib/audioMath";
import { AZURE_SOURCES, AZURE_TARGETS, azureVoicesFor, resolveAzureVoice } from "../../lib/azureLanguages";
import { GEMINI_TARGETS } from "../../lib/geminiLive";
import { checkGlossaryFile, formatGlossarySize, GLOSSARY_ACCEPT } from "../../lib/glossaryFile";
import { OUTPUT_LANGUAGES } from "../../lib/languages";
import { outputChannelOptions } from "../../lib/outputChannels";
import { SLOT_COUNT, type ChannelSlot } from "../../lib/settings";
import { generateRoomCode, normalizeRoomCode, ROOM_CODE_LENGTH } from "../../lib/signaling";
import { el } from "../dom";
import { KeyPicker } from "../keyPicker";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// Pre-service setup, and the first-run landing (a saved token is required
/// before Live/Diagnostics are reachable). Device changes are disabled while a
/// session is live because swapping the device mid-session would force a
/// reconnect; language/voice changes apply on the next Go Live.
///
/// On Azure and Gemini the card becomes per-feed: the church runs two
/// simultaneous translations (e.g. English on Dante channel 1, Russian on
/// channel 2), so each feed gets its own language, voice (Azure only — Gemini
/// mimics the speaker), and output channel.
interface SlotControls {
  block: HTMLElement;
  fields: HTMLElement;
  enable: HTMLInputElement | null;
  language: HTMLSelectElement;
  voice: HTMLSelectElement;
  /// The voice picker's whole field — hidden on Gemini, whose voice is not
  /// selectable.
  voiceField: HTMLElement;
  output: HTMLSelectElement;
}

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
  private audioTestResult!: HTMLElement;
  private audioTestButton!: HTMLButtonElement;
  private liveNote!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private engineSelect!: HTMLSelectElement;
  private engineHint!: HTMLElement;
  private sourceField!: HTMLElement;
  private sourceSelect!: HTMLSelectElement;
  private openaiLangField!: HTMLElement;
  private openaiLangSelect!: HTMLSelectElement;
  private openaiKeySection!: HTMLElement;
  private openaiKeyPicker!: KeyPicker;
  private geminiSection!: HTMLElement;
  private glossaryFileInput!: HTMLInputElement;
  private glossaryDrop!: HTMLButtonElement;
  private glossaryState!: HTMLElement;
  private glossaryDownload!: HTMLButtonElement;
  private glossaryClear!: HTMLButtonElement;
  /// A rejected drop's message, shown until the next successful load. Held
  /// here (not in settings) — it's screen state, not configuration.
  private glossaryError: string | null = null;
  private geminiKeyPicker!: KeyPicker;
  private feedsSection!: HTMLElement;
  private slots: SlotControls[] = [];
  private tokenValue!: HTMLElement;
  private volumeInput!: HTMLInputElement;
  private listenersInput!: HTMLInputElement;
  private roomCodeInput!: HTMLInputElement;
  private roomCodeError!: HTMLElement;
  private lineCountInput!: HTMLInputElement;

  constructor(private readonly store: AppStore) {}

  mount(root: HTMLElement): void {
    this.root = root;
    const s = this.store.settings;

    // MARK: Audio devices

    this.inputSelect = el("select", {
      onchange: (e) => void this.store.setInputDevice((e.target as HTMLSelectElement).value || null),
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
      // Re-probes the device's channel count so the per-feed output pickers match.
      onchange: (e) => void this.store.setOutputDevice((e.target as HTMLSelectElement).value || null),
    });
    this.missingBanner = el("div", { class: "banner warn" });
    this.deviceErrorBanner = el("div", { class: "banner danger" });
    this.audioTestResult = el("div", { class: "test-result" });
    this.liveNote = el("div", { class: "banner warn" }, [
      "A session is live — device changes apply after you Stop and go live again.",
    ]);
    this.canvas = el("canvas", { class: "vu", width: 600, height: 44 });

    // The same meter-in-a-well the Live rail carries, printed ruler included,
    // so the input level looks like the same instrument read in both places.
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

    this.deviceFields = el("div", {}, [
      el("div", { class: "field", "data-tour": "input" }, [
        el("label", {}, ["Input — from the soundboard"]),
        this.inputSelect,
      ]),
      this.channelField,
      el("div", { class: "field", "data-tour": "output" }, [
        el("label", {}, ["Output — to the headset transmitter"]),
        this.outputSelect,
      ]),
      el("div", { class: "field", "data-tour": "meter" }, [
        el("label", {}, ["Input level"]),
        el("div", { class: "well meter-well" }, [this.canvas, ruler]),
      ]),
    ]);

    this.audioCard = el("div", { class: "chassis-section" }, [
      el("span", { class: "silkscreen" }, ["Audio"]),
      el("p", { class: "section-hint" }, ["Where sound comes from, and where each feed goes."]),
      this.deviceErrorBanner,
      this.missingBanner,
      this.liveNote,
      this.deviceFields,
      el("div", { class: "row" }, [
        el(
          "button",
          {
            class: "subtle",
            "data-tour": "device-access",
            onclick: () => void this.store.loadDevices(),
          },
          ["↻ Refresh devices"],
        ),
        (this.audioTestButton = el(
          "button",
          {
            class: "subtle",
            "data-tour": "test-tone",
            onclick: () => void this.store.testAudioOutput(),
          },
          ["♪ Test audio output"],
        )),
      ]),
      this.audioTestResult,
    ]);

    // MARK: Translation

    this.engineSelect = el(
      "select",
      {
        onchange: (e) => {
          const value = (e.target as HTMLSelectElement).value;
          s.engine = value === "azure" || value === "gemini" ? value : "openai";
          this.store.emit();
        },
      },
      [
        el("option", { value: "openai" }, ["OpenAI Realtime (sounds like speaker)"]),
        el("option", { value: "azure" }, ["Azure (fixed voice · more languages)"]),
        el("option", { value: "gemini" }, ["Gemini Live Translate (experimental)"]),
      ],
    );
    this.engineHint = el("label", { class: "hint" }, []);

    this.sourceSelect = el(
      "select",
      { onchange: (e) => (s.azureSource = (e.target as HTMLSelectElement).value) },
      AZURE_SOURCES.map((l) => el("option", { value: l.code }, [l.name])),
    );
    this.sourceField = el("div", { class: "field" }, [
      el("label", {}, ["Speaker's language"]),
      this.sourceSelect,
    ]);

    // OpenAI keeps a single target (it can't run simultaneous feeds).
    this.openaiLangSelect = el(
      "select",
      {
        onchange: (e) => {
          s.targetLanguage = (e.target as HTMLSelectElement).value;
          this.store.emit();
        },
      },
      OUTPUT_LANGUAGES.map((l) => el("option", { value: l.code }, [l.name])),
    );
    this.openaiLangField = el("div", { class: "field", "data-tour": "languages" }, [
      el("label", {}, ["Listeners hear"]),
      this.openaiLangSelect,
      el("label", { class: "hint" }, ["Speaker's language is detected automatically."]),
    ]);

    // Bring-your-own-billing for the OpenAI engine: the selected key mints the
    // session credential straight from OpenAI and wins over the server flow —
    // usage lands on that account. Same storage contract as the operator token:
    // this browser only.
    this.openaiKeyPicker = new KeyPicker({
      keys: s.openaiKeys,
      provider: "OpenAI",
      placeholder: "OpenAI API key (sk-…)",
      onChange: () => this.store.emit(),
    });
    this.openaiKeySection = this.openaiKeyPicker.element;
    // The tour points here: this is where a church puts the key it pays with.
    this.openaiKeySection.setAttribute("data-tour", "key");

    // Gemini: languages live in the per-feed blocks (it multi-feeds like
    // Azure). Its own pieces here are the terminology glossary (a dropped
    // text file) and the operator's own API key, stored in this browser
    // exactly like the operator token.
    this.glossaryFileInput = el("input", { type: "file", accept: GLOSSARY_ACCEPT, hidden: true });
    this.glossaryFileInput.addEventListener("change", () => {
      const file = this.glossaryFileInput.files?.[0];
      if (file) void this.loadGlossary(file);
      this.glossaryFileInput.value = ""; // same file re-droppable after Clear
    });
    this.glossaryDrop = el(
      "button",
      {
        class: "glossary-drop",
        onclick: () => this.glossaryFileInput.click(),
      },
      ["Drop the glossary file here — or click to choose (.md / .txt / .csv)"],
    );
    for (const evt of ["dragover", "dragenter"] as const) {
      this.glossaryDrop.addEventListener(evt, (e) => {
        e.preventDefault();
        this.glossaryDrop.classList.add("dragover");
      });
    }
    this.glossaryDrop.addEventListener("dragleave", () => this.glossaryDrop.classList.remove("dragover"));
    this.glossaryDrop.addEventListener("drop", (e) => {
      e.preventDefault();
      this.glossaryDrop.classList.remove("dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) void this.loadGlossary(file);
    });
    this.glossaryState = el("div", { class: "test-result" }, []);
    this.glossaryDownload = el(
      "button",
      { class: "subtle", onclick: () => this.downloadGlossary() },
      ["Download current"],
    );
    this.glossaryClear = el(
      "button",
      {
        class: "subtle",
        onclick: () => {
          s.geminiGlossary = null;
          this.store.emit();
        },
      },
      ["Clear"],
    );
    const templateLink = el("a", { href: "/glossary-template.md", download: "glossary.md" }, [
      "glossary-template.md",
    ]);
    this.geminiKeyPicker = new KeyPicker({
      keys: s.geminiKeys,
      provider: "Google",
      placeholder: "Gemini API key (AIza… or 53-char key)",
      onChange: () => this.store.emit(),
    });
    this.geminiSection = el("div", {}, [
      el("div", { class: "field" }, [
        el("label", {}, ["Translation glossary (optional)"]),
        this.glossaryFileInput,
        this.glossaryDrop,
        this.glossaryState,
        el("div", { class: "row" }, [this.glossaryDownload, this.glossaryClear]),
        el("label", { class: "hint" }, [
          "A plain-text document of terminology, name renderings, and scripture-reference rules, " +
            "sent to the translator at the start of every session. Applies to all feeds; takes " +
            "effect at the next Go Live. Start from the template: ",
          templateLink,
          " — edit it in any text editor and drop it back here.",
        ]),
      ]),
      this.geminiKeyPicker.element,
    ]);

    this.slots = Array.from({ length: SLOT_COUNT }, (_, i) => this.buildSlot(i));
    // Feeds sit side by side rather than stacked: they're peers, and a
    // two-language service should be comparable at a glance.
    this.feedsSection = el("div", { class: "feed-grid" }, this.slots.map((c) => c.block));

    // MARK: Token + preferences

    this.tokenValue = el("span", {}, []);
    const tokenInput = el("input", {
      type: "password",
      autocomplete: "off",
      placeholder: "Operator token",
    });
    const tokenCard = el("div", { class: "chassis-section" }, [
      el("span", { class: "silkscreen" }, ["Operator token"]),
      el("p", { class: "section-hint" }, ["Unlocks this console. Stored in this browser only."]),
      el("div", { class: "row" }, [el("div", { class: "sub" }, ["Current: ", this.tokenValue])]),
      el("div", { class: "field" }, [tokenInput]),
      el("div", { class: "row" }, [
        el(
          "button",
          {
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
    // Setup, not an operating control: switching listener streaming off mid
    // service would cut every phone at once, so it lives here rather than on
    // the Live screen. Takes effect at the next Go Live.
    this.listenersInput = el("input", {
      type: "checkbox",
      ...(s.listenersEnabled ? { checked: true } : {}),
      onchange: (e) => {
        s.listenersEnabled = (e.target as HTMLInputElement).checked;
        this.store.emit();
      },
    });
    // A permanent room code, so the QR can be printed instead of read off the
    // Live screen every week. Blank keeps the original behaviour (a fresh
    // random code per session) — a church that hasn't printed anything is
    // strictly better off with a code that expires.
    //
    // Validated on the way out and rewritten to what was actually stored, so
    // the field can never show a code the console will not open. `Suggest`
    // exists because the alphabet drops the letters that get misread aloud,
    // and inventing a code by hand tends to reach for exactly those.
    this.roomCodeInput = el("input", {
      type: "text",
      maxlength: ROOM_CODE_LENGTH,
      placeholder: "New code each service",
      spellcheck: false,
      autocapitalize: "characters",
      value: s.fixedRoomCode ?? "",
      onchange: (e) => {
        const typed = (e.target as HTMLInputElement).value.trim();
        const usable = typed === "" || normalizeRoomCode(typed) !== null;
        // A typo must not quietly un-set a code the church has already printed
        // — the saved code stands and the field snaps back to it.
        if (usable) s.fixedRoomCode = typed === "" ? null : typed;
        this.roomCodeInput.value = s.fixedRoomCode ?? "";
        this.roomCodeError.textContent = usable
          ? ""
          : `Not a usable code — ${ROOM_CODE_LENGTH} characters, no I O S Z U or V.`;
        this.store.emit();
      },
    });
    this.roomCodeError = el("div", { class: "hint hint-warn" });
    const prefsCard = el("div", { class: "chassis-section" }, [
      el("span", { class: "silkscreen" }, ["Preferences"]),
      el("p", { class: "section-hint" }, ["Defaults for the operating surface."]),
      // The headline preference gets a real switch on a raised row — the
      // whole row is the control, and ON is lit in the lamp's gold.
      el("label", { class: "switch-row", "data-tour": "listeners" }, [
        this.listenersInput,
        el("span", { class: "switch", "aria-hidden": "true" }),
        el("span", { class: "switch-copy" }, [
          el("span", { class: "switch-title" }, ["Listeners on their phones"]),
          el("span", { class: "switch-hint" }, [
            "Opens a room at Go Live. Congregants open /listen.html on the church wifi and enter the code shown on the Live screen. Audio goes direct to their phones and never leaves the building.",
          ]),
        ]),
      ]),
      el("div", { class: "field" }, [
        el("label", {}, ["Permanent room code"]),
        el("div", { class: "room-code-row" }, [
          this.roomCodeInput,
          el(
            "button",
            {
              class: "subtle",
              onclick: () => {
                this.roomCodeInput.value = generateRoomCode();
                this.roomCodeInput.dispatchEvent(new Event("change"));
              },
            },
            ["Suggest"],
          ),
        ]),
        this.roomCodeError,
        el("label", { class: "hint" }, [
          "Set one and the QR never changes, so it can be printed on the bulletin or a sign by the door. Leave it blank for a fresh code every service.",
        ]),
      ]),
      el("div", { class: "field" }, [el("label", {}, ["Default output volume"]), this.volumeInput]),
      el("div", { class: "field" }, [el("label", {}, ["Caption lines on screen"]), this.lineCountInput]),
    ]);

    // One chassis, four sections divided by hairlines — the same machine face
    // as the Live rail, laid out as a 2×2 grid (Translation | Audio over
    // Preferences | Operator token) so setup reads as the instrument's back
    // panel, not a separate document.
    root.append(
      el("div", { class: "chassis chassis-row settings-grid" }, [
        el("div", { class: "chassis-section" }, [
          el("span", { class: "silkscreen" }, ["Translation"]),
          el("p", { class: "section-hint" }, [
            "Engine, languages, and voices — changes apply at the next Go Live.",
          ]),
          el("div", { class: "field" }, [
            el("label", {}, ["Engine"]),
            this.engineSelect,
            this.engineHint,
          ]),
          this.sourceField,
          this.openaiLangField,
          this.openaiKeySection,
          this.geminiSection,
          this.feedsSection,
        ]),
        this.audioCard,
        prefsCard,
        tokenCard,
      ]),
    );
    this.update();
  }

  /// One simultaneous feed's controls. Feed 1 is always on; feed 2 has an
  /// enable checkbox so the single-language setup stays a single dropdown.
  private buildSlot(index: number): SlotControls {
    const language = el("select", {
      onchange: (e) => {
        // Changing the language invalidates the voice, so reset it to that
        // language's default rather than leaving a mismatched voice id.
        this.patchSlot(index, {
          targetLanguage: (e.target as HTMLSelectElement).value,
          voiceId: null,
        });
      },
    });
    const voice = el("select", {
      onchange: (e) => this.patchSlot(index, { voiceId: (e.target as HTMLSelectElement).value || null }),
    });
    const output = el("select", {
      onchange: (e) => this.patchSlot(index, { output: (e.target as HTMLSelectElement).value }),
    });

    const enable =
      index === 0
        ? null
        : el("input", {
            type: "checkbox",
            onchange: (e) => this.patchSlot(index, { enabled: (e.target as HTMLInputElement).checked }),
          });

    const voiceField = el("div", { class: "field" }, [
      el("label", {}, ["Voice"]),
      voice,
      el("label", { class: "hint" }, ["Fixed — it never changes mid-service."]),
    ]);
    const fields = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, ["Listeners hear"]), language]),
      voiceField,
      el("div", { class: "field" }, [
        el("label", {}, ["Output"]),
        output,
        el("label", { class: "hint" }, ["Which channel of the interface this feed goes to."]),
      ]),
    ]);

    const heading = enable
      ? el("label", { class: "feed-toggle" }, [enable, ` Second language (feed ${index + 1})`])
      : el("h3", { class: "feed-title" }, [`Feed ${index + 1}`]);

    return {
      // Same tile treatment as the Live screen's feed tiles, so a feed looks
      // like the same object whether you're configuring it or watching it run.
      block: el("div", { class: "feed tile" }, [heading, fields]),
      fields,
      enable,
      language,
      voice,
      voiceField,
      output,
    };
  }

  /// Read a dropped/chosen glossary file into settings. Validation messages
  /// land on the state line, written for the booth, never a silent no-op.
  private async loadGlossary(file: File): Promise<void> {
    if (this.store.channel?.isActive) return; // live: controls are disabled, drop can still fire
    let text: string;
    try {
      text = await file.text();
    } catch (e) {
      this.glossaryError = `could not read ${file.name}: ${String(e)}`;
      this.store.emit();
      return;
    }
    const verdict = checkGlossaryFile(file.name, text);
    if (!verdict.ok) {
      this.glossaryError = verdict.error;
    } else {
      this.glossaryError = null;
      this.store.settings.geminiGlossary = verdict.text;
      this.store.settings.geminiGlossaryName = file.name;
    }
    this.store.emit();
  }

  /// Round-trip: the stored glossary back out as a file, so the operator can
  /// edit the live version without hunting for the original document.
  private downloadGlossary(): void {
    const s = this.store.settings;
    const text = s.geminiGlossary;
    if (!text) return;
    const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
    const a = el("a", { href: url, download: s.geminiGlossaryName ?? "glossary.md" });
    a.click();
    URL.revokeObjectURL(url);
  }

  private patchSlot(index: number, patch: Partial<ChannelSlot>): void {
    const slots = this.store.settings.channelSlots;
    slots[index] = { ...slots[index]!, ...patch };
    this.store.settings.channelSlots = slots;
    this.store.emit();
  }

  update(): void {
    const s = this.store.settings;
    const active = this.store.channel?.isActive ?? false;
    this.tokenValue.textContent = s.token ? "set ✓" : "not set";

    const azure = s.engine === "azure";
    const gemini = s.engine === "gemini";
    const multiFeed = azure || gemini;
    this.engineSelect.value = s.engine;
    this.engineSelect.disabled = active;
    this.engineHint.textContent = azure
      ? "Fixed voice you choose (never flips), real-time, runs two languages at once on separate channels. Literal translations — hearing mistakes come out verbatim."
      : gemini
        ? "Preview model, best translation quality on clean single-speaker audio (see docs/asr-benchmark), runs two languages at once on separate channels. Voice mimics the speaker; runs ~4 s behind live."
        : "Sounds like the speaker and lowest latency, but the voice can shift/gender-flip. One language at a time — two simultaneous languages with per-channel routing are on Azure or Gemini.";

    // OpenAI: single target picker + optional own key. Azure and Gemini:
    // per-feed blocks; Gemini adds translation notes + key.
    this.openaiLangField.style.display = multiFeed ? "none" : "";
    this.openaiKeySection.style.display = multiFeed ? "none" : "";
    this.openaiKeyPicker.update(active);
    this.geminiSection.style.display = gemini ? "" : "none";
    this.sourceField.style.display = azure ? "" : "none";
    this.feedsSection.style.display = multiFeed ? "" : "none";
    this.openaiLangSelect.value = OUTPUT_LANGUAGES.some((l) => l.code === s.targetLanguage)
      ? s.targetLanguage
      : "en";
    this.openaiLangSelect.disabled = active;
    const glossary = s.geminiGlossary;
    this.glossaryDrop.disabled = active;
    this.glossaryState.style.display = glossary || this.glossaryError ? "" : "none";
    if (this.glossaryError) {
      this.glossaryState.textContent = `✗ ${this.glossaryError}`;
      this.glossaryState.className = "test-result bad";
    } else if (glossary) {
      this.glossaryState.textContent = `✓ ${s.geminiGlossaryName ?? "glossary"} · ${formatGlossarySize(glossary)} — sent with every session`;
      this.glossaryState.className = "test-result good";
    }
    this.glossaryDownload.style.display = glossary ? "" : "none";
    this.glossaryClear.style.display = glossary ? "" : "none";
    this.glossaryClear.disabled = active;
    this.geminiKeyPicker.update(active);
    this.sourceSelect.value = s.azureSource;
    this.sourceSelect.disabled = active;

    if (multiFeed) {
      const slots = s.channelSlots;
      const outputOptions = outputChannelOptions(this.store.outputChannelCount);
      const languageOptions = azure
        ? AZURE_TARGETS.map((t) => ({ value: t.code, label: t.name }))
        : GEMINI_TARGETS.map((t) => ({ value: t.code, label: t.name }));
      this.slots.forEach((controls, i) => {
        const slot = slots[i]!;
        if (controls.enable) {
          controls.enable.checked = slot.enabled;
          controls.enable.disabled = active;
        }
        controls.fields.style.display = slot.enabled ? "" : "none";

        this.fillOptions(controls.language, languageOptions);
        controls.language.value = slot.targetLanguage;
        controls.language.disabled = active;

        // Gemini's voice mimics the speaker — there is nothing to pick.
        controls.voiceField.style.display = azure ? "" : "none";
        if (azure) {
          this.fillOptions(
            controls.voice,
            azureVoicesFor(slot.targetLanguage).map((v) => ({ value: v.id, label: v.label })),
          );
          controls.voice.value = resolveAzureVoice(slot.targetLanguage, slot.voiceId);
          controls.voice.disabled = active;
        }

        this.fillOptions(controls.output, outputOptions);
        controls.output.value = slot.output;
        controls.output.disabled = active;
      });
    }

    // The Audio card is always visible so the operator can always retry; the
    // device error and the pickers swap depending on whether access succeeded.
    // Disabled while a tone is in flight: the tone is long enough now that an
    // operator who hasn't heard it yet WILL click again, and overlapping runs
    // raced each other's verdict onto the shared result line.
    this.audioTestButton.disabled = this.store.audioTestRunning;
    const testResult = this.store.audioTestResult;
    this.audioTestResult.style.display = testResult ? "" : "none";
    this.audioTestResult.textContent = testResult ?? "";
    this.audioTestResult.className = `test-result ${testResult?.startsWith("✗") ? "bad" : "good"}`;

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
      this.fillOptions(this.channelSelect, channelOptions(count));
      this.channelSelect.value = s.inputChannel === null ? "" : String(s.inputChannel);
      this.channelSelect.disabled = active;
    }

    // An unlit scale, not a blank rectangle, when there's nothing to meter —
    // the same idle face the Live rail shows.
    // Levels seen here count as Setup's proof too: an operator who lines the
    // input up on this screen has already answered the question Setup asks,
    // and being made to answer it twice on another screen would be silly.
    this.meter.onLevel = (dbfs) => this.store.noteInputLevel(dbfs);
    if (this.store.inputStream && !active) this.meter.attach(this.store.inputStream, this.canvas);
    else this.meter.idle(this.canvas);
  }

  /// Rebuild a select's options only when the set actually changed, so an open
  /// dropdown or focus is never yanked away by an unrelated update.
  private fillOptions(select: HTMLSelectElement, options: { value: string; label: string }[]): void {
    const want = options.map((o) => `${o.value} ${o.label}`).join("|");
    if (select.dataset.options === want) return;
    select.dataset.options = want;
    select.replaceChildren(...options.map((o) => el("option", { value: o.value }, [o.label])));
  }

  private fillDevices(
    select: HTMLSelectElement,
    devices: AudioDeviceInfo[],
    selected: string | null,
  ): void {
    this.fillOptions(select, [
      { value: "", label: "System default" },
      ...devices.map((d) => ({ value: d.deviceId, label: d.label })),
    ]);
    select.value = selected ?? "";
  }

  unmount(): void {
    this.meter.onLevel = null;
    this.meter.detach();
    this.root.replaceChildren();
  }
}
