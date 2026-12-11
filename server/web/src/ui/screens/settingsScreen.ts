import { channelOptions, resolveDevice, type AudioDeviceInfo } from "../../channel/audioDevices";
import { joinHost, LISTEN_PATH, pairingBase, qrElement } from "../../lib/joinQr";
import { pairingUrl } from "../../lib/remoteAuth";
import { DBFS_FLOOR, faderLabel, HOUSE_TRIM_DB } from "../../lib/audioMath";
import { defaultGeminiLiveModel, GEMINI_TARGETS, isGeminiTarget } from "../../lib/geminiLive";
import { GEMINI_LIVE_MODELS } from "../../lib/geminiModels";
import { checkGlossaryFile, formatGlossarySize, GLOSSARY_ACCEPT } from "../../lib/glossaryFile";
import { outputChannelOptions } from "../../lib/outputChannels";
import { ON_DEMAND_LIMIT_MAX, SLOT_COUNT, type ChannelSlot } from "../../lib/settings";
import { billingEnabled, CONTACT_EMAIL } from "../../lib/site";
import { generateRoomCode, normalizeRoomCode, ROOM_CODE_LENGTH } from "../../lib/signaling";
import { el, pointerHeld } from "../dom";
import { KeyPicker } from "../keyPicker";
import type { AppStore } from "../store";
import { VuMeter } from "../vuMeter";
import type { Screen } from "./screen";

/// Pre-service setup, and the first-run landing (a selected API key is required
/// before Live is reachable). Device changes and the test tone are disabled
/// while a session is live — swapping the device mid-session would force a
/// reconnect, and the tone would play to the listeners; language changes
/// apply on the next Go Live.
///
/// The Languages section is per-feed: the church runs two simultaneous
/// translations (e.g. English on Dante channel 1, Russian on channel 2), so
/// each feed gets its own language and output channel. There is no voice
/// picker — Gemini mimics the speaker.
interface SlotControls {
  block: HTMLElement;
  fields: HTMLElement;
  /// What an unticked feed says instead of its pickers, so the tile reads as
  /// a slot switched off rather than an empty box.
  offNote: HTMLElement | null;
  enable: HTMLInputElement | null;
  language: HTMLSelectElement;
  output: HTMLSelectElement;
}

/// Chrome's ceilings on one device's channels: capture is stereo at most, and
/// playback stops at 32 (media::limits::kMaxChannels). See channelLimitHint.
const BROWSER_INPUT_CHANNELS = 2;
const BROWSER_OUTPUT_CHANNELS = 32;

/// The rest of a field's explanation, folded under its one-line hint. Settings
/// used to print all of it, and read like a manual (2026-12-11): the short
/// line says what the control does, and anything else true about it waits
/// here for the operator who asks.
function more(body: (Node | string)[]): HTMLDetailsElement {
  return el("details", { class: "more" }, [
    el("summary", {}, ["More"]),
    el("div", { class: "more-body" }, body),
  ]);
}

/// The sections, in the order an operator comes to do things, and the ids
/// the side index scrolls to.
///
/// Account & key leads (2026-12-11): it is the one section a new console
/// cannot run without, and the walkthrough and Setup both send a first-time
/// operator to it before anything else. It is short, so the operator who
/// came to change a language scrolls past very little.
const SECTIONS = [
  { id: "settings-account", label: "Account & key" },
  { id: "settings-languages", label: "Languages" },
  { id: "settings-sound", label: "Sound" },
  { id: "settings-phones", label: "Phones & QR code" },
  { id: "settings-remote", label: "Remote control" },
] as const;

/// How long the page must be still before an index click's scroll counts as
/// settled, where the browser has no `scrollend` event to say so.
const SCROLL_SETTLE_MS = 150;
const RELEASE_EVENTS = ["wheel", "touchstart", "pointerdown"] as const;

export class SettingsScreen implements Screen {
  private readonly meter = new VuMeter();
  private root!: HTMLElement;
  private inputSelect!: HTMLSelectElement;
  private channelField!: HTMLElement;
  private channelLimitHint!: HTMLElement;
  private channelLimitMore!: HTMLDetailsElement;
  private keySyncMore!: HTMLElement;
  private channelSelect!: HTMLSelectElement;
  private outputSelect!: HTMLSelectElement;
  private missingBanner!: HTMLElement;
  private deviceErrorBanner!: HTMLElement;
  private deviceFields!: HTMLElement;
  private meterField!: HTMLElement;
  private audioTestResult!: HTMLElement;
  private audioTestTargetField!: HTMLElement;
  private audioTestTargetSelect!: HTMLSelectElement;
  private audioTestButton!: HTMLButtonElement;
  private liveNote!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private glossaryFileInput!: HTMLInputElement;
  private glossaryDrop!: HTMLButtonElement;
  private glossaryState!: HTMLElement;
  private glossaryDownload!: HTMLButtonElement;
  private glossaryClear!: HTMLButtonElement;
  /// A rejected drop's message, shown until the next successful load. Held
  /// here (not in settings) — it's screen state, not configuration.
  private glossaryError: string | null = null;
  private geminiKeyPicker!: KeyPicker;
  private modelSelect!: HTMLSelectElement;
  private keySyncBlock!: HTMLElement;
  private keySyncHint!: HTMLElement;
  private keySyncPass!: HTMLInputElement;
  private keySyncAction!: HTMLButtonElement;
  private keySyncOff!: HTMLButtonElement;
  private keySyncError!: HTMLElement;
  private interpreterInput!: HTMLInputElement;
  private feedsSection!: HTMLElement;
  private slots: SlotControls[] = [];
  private volumeInput!: HTMLInputElement;
  private volumeReadout!: HTMLElement;
  private volumeHeld: () => boolean = () => false;
  private listenersInput!: HTMLInputElement;
  private onDemandInput!: HTMLInputElement;
  private roomCodeInput!: HTMLInputElement;
  private roomCodeError!: HTMLElement;
  private wifiSsidInput!: HTMLInputElement;
  private remoteInput!: HTMLInputElement;
  private remoteBlock!: HTMLElement;
  private remoteStatus!: HTMLElement;
  private remotePairing!: HTMLDetailsElement;
  private remoteQr!: HTMLElement;
  private remoteManual!: HTMLElement;
  /// The pairing URL currently drawn, so reopening the disclosure does not
  /// re-encode a QR that has not changed. Rotating the key changes the URL,
  /// which is exactly when a redraw is wanted.
  private renderedPairingUrl: string | null = null;
  private indexLinks: HTMLAnchorElement[] = [];
  private sectionEls: HTMLElement[] = [];
  private spyFrame = 0;
  /// The section an index click asked for, held only while the click's own
  /// smooth scroll is running: its scroll events would otherwise re-run the
  /// spy mid-flight and light each section it passes. Released when that
  /// scroll settles, whatever moves the page next (a drag, Tab, find, the
  /// walkthrough) is the spy's to report.
  private pinnedSection: number | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /// The last section an index click asked for. A section the page cannot
  /// lift to the top (Phones, above a short last section) still wins at the
  /// page's bottom while it is on screen, rather than the last section.
  private clickedSection: number | null = null;
  private readonly settle = (): void => {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    if (this.pinnedSection === null) return;
    this.pinnedSection = null;
    this.markCurrentSection();
  };
  /// A hand on the page — a wheel, a touch, a press (which is also how a
  /// scrollbar drag begins) — ends a click's hold at once, without waiting
  /// for the click's scroll to settle.
  private readonly release = (): void => this.settle();
  private readonly onScroll = (): void => {
    // Still moving: push the settle back. `scrollend`, where the browser has
    // it, settles sooner and exactly.
    if (this.pinnedSection !== null) this.armSettle();
    if (this.spyFrame) return;
    this.spyFrame = requestAnimationFrame(() => {
      this.spyFrame = 0;
      this.markCurrentSection();
    });
  };
  private armSettle(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(this.settle, SCROLL_SETTLE_MS);
  }
  private wifiPasswordInput!: HTMLInputElement;
  private lineCountInput!: HTMLInputElement;
  /// The key store as the backup last heard about it — list and selection,
  /// serialised. The picker calls onChange for every event it has, including
  /// opening its form and cancelling it, and each of those used to cost a
  /// 600k-round PBKDF2 derivation and an upload. Comparing against this
  /// makes "changed" mean the keys changed. It holds the same plaintext the
  /// store already holds in this process, so it adds no exposure.
  private keySnapshot = "";
  /// One re-seal at a time. A second change arriving mid-flight is remembered
  /// and run once after — never in parallel, where two uploads could land in
  /// either order and leave the church's row one edit behind.
  private resyncInFlight = false;
  private resyncQueued = false;

  constructor(private readonly store: AppStore) {}

  /// Bumped by every change to the permanent-code field, so a slow answer
  /// about a code the operator has since typed over is dropped.
  private roomCodeAttempt = 0;

  /// Saves the permanent room code — after recording it as this
  /// organization's, when there is an organization to record it against. A
  /// code another organization holds is refused HERE, before anyone prints a
  /// sign with it, rather than at the first service that tries to open it.
  private async saveRoomCode(typed: string): Promise<void> {
    const s = this.store.settings;
    const attempt = ++this.roomCodeAttempt;
    const code = typed === "" ? null : normalizeRoomCode(typed);
    const settle = (error: string): void => {
      this.roomCodeInput.value = s.fixedRoomCode ?? "";
      this.roomCodeError.textContent = error;
      this.store.emit();
    };
    // A typo must not quietly un-set a code the church has already printed
    // — the saved code stands and the field snaps back to it.
    if (typed !== "" && code === null) {
      settle(`Not a usable code — ${ROOM_CODE_LENGTH} characters, no I O S Z U or V.`);
      return;
    }
    let unchecked = false;
    // Asked even for the code already saved: binding one's own code again is
    // free.
    if (code !== null && this.store.account.state.kind === "signed-in") {
      this.roomCodeError.textContent = `Checking ${code}…`;
      const answer = await this.store.bindRoomCode(code, false);
      if (attempt !== this.roomCodeAttempt) return;
      if (answer === "taken") {
        settle(
          `${code} belongs to another organization — choose a different code. If it is your own (already on your signs, or set up under a different account), write to ${CONTACT_EMAIL}.`,
        );
        return;
      }
      if (answer === "in_use") {
        settle(
          `${code} is in use by another console, now or earlier today — choose a different code, or enter it again tomorrow if that console was yours.`,
        );
        return;
      }
      if (answer === "disputed") {
        // Saved: it works as it always has. But it is not protected, and
        // only somebody who knows whose sign it is can settle that.
        s.fixedRoomCode = code;
        settle(
          `Saved. More than one organization has used ${code}, so it is not reserved for yours yet — write to ${CONTACT_EMAIL} to settle it.`,
        );
        return;
      }
      unchecked = answer === "unknown";
    }
    s.fixedRoomCode = code;
    // Saved either way — being offline must not block Settings — but said:
    // this is the moment before a sign gets printed.
    settle(
      unchecked
        ? `Saved, but could not check that no other organization uses ${code}. It is checked when phones next open — do that once before printing it.`
        : "",
    );
  }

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
    // What the BROWSER exposes, which is not always what the interface has.
    // Chrome opens at most 32 output channels of a device and, for capture,
    // only the first two — so a Dante Virtual Soundcard set to 64x64 reads as
    // 2 in / 32 out here (the church's tech team, 2026-10-28). Nothing on this
    // page can raise those numbers; the patch in Dante Controller can work
    // within them, so the hint says how.
    this.channelLimitHint = el("label", { class: "hint" }, [""]);
    this.channelLimitMore = more([
      `Chrome opens at most ${BROWSER_INPUT_CHANNELS} inputs and ${BROWSER_OUTPUT_CHANNELS} outputs ` +
        `of one device. On a Dante Virtual Soundcard, patch the speaker's mic to input 1 or 2 ` +
        `and the headset feeds to outputs 1–${BROWSER_OUTPUT_CHANNELS}.`,
    ]);
    this.outputSelect = el("select", {
      // Re-probes the device's channel count so the per-feed output pickers match.
      onchange: (e) => void this.store.setOutputDevice((e.target as HTMLSelectElement).value || null),
    });
    this.missingBanner = el("div", { class: "banner warn" });
    this.deviceErrorBanner = el("div", { class: "banner danger" });
    this.audioTestResult = el("div", { class: "test-result" });
    this.audioTestTargetSelect = el("select", {
      onchange: (e) => this.store.setAudioTestTarget((e.target as HTMLSelectElement).value),
    });
    // Only with two outputs to choose between. The sound team asked for it
    // walking the room: one feed's channel at a time tells you which cable is
    // which, and All proves the lot before a service.
    this.audioTestTargetField = el("div", { class: "field" }, [
      el("label", {}, ["Test tone goes to"]),
      this.audioTestTargetSelect,
    ]);
    this.liveNote = el("div", { class: "banner warn" }, [
      "A session is live — device changes apply after you End Session and go live again.",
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
        this.channelLimitHint,
        this.channelLimitMore,
      ]),
    ]);
    // Hidden with the device pickers: there is nothing to meter until the
    // browser has been allowed to hear the desk.
    this.meterField = el("div", { class: "field", "data-tour": "meter" }, [
      el("label", {}, ["Input level"]),
      el("div", { class: "well meter-well" }, [this.canvas, ruler]),
    ]);

    // The Sound section's left column: the path itself, then the tone that
    // proves it.
    const soundPath = el("div", {}, [
      this.deviceFields,
      this.audioTestTargetField,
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
          ["Send test tone"],
        )),
      ]),
      this.audioTestResult,
    ]);

    // MARK: Translation

    // No engine picker. Gemini Live has been the only engine since 2026-08-20 —
    // the OpenAI engine could not speak Estonian, which is this church's main
    // feed, and ran one language where the desk runs two. A dropdown with one
    // option is a decision the operator cannot make, presented as though they
    // could.

    // Languages live in the per-feed blocks (Gemini multi-feeds), so the
    // engine's own piece here is the terminology glossary — a dropped text
    // file. Its API key has the credential quadrant to itself.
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
      ["Drop a glossary file here, or click to choose · .md .txt .csv"],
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
    // Scripture, book names and a reverent register — sent to the translator
    // for a keynote, those rules would do harm, so the church set is its own file.
    const churchTemplateLink = el("a", { href: "/glossary-church.md", download: "glossary.md" }, [
      "the church template",
    ]);
    // Carrying the church's keys to another laptop, without this deployment
    // being able to read them.
    //
    // Every other setting follows the account already; the key was the one
    // exception, so a volunteer on a fresh machine got the whole desk back
    // except the field without which nothing runs. It is an exception for a
    // real reason — a table of provider keys is what an attacker would come
    // for — so the browser seals them under a passphrase the church picks and
    // only ciphertext leaves. See lib/keyVault.ts.
    //
    // One field and one button, whose meaning comes from the state the church
    // is in: nothing stored, stored but not opened here, or open. An operator
    // never chooses between "set up" and "restore" — the console already knows
    // which of those this machine is looking at.
    this.keySyncHint = el("p", { class: "section-hint" }, [""]);
    this.keySyncPass = el("input", {
      type: "password",
      placeholder: "Key passphrase",
      autocomplete: "off",
      spellcheck: false,
      onkeydown: (e: Event) => {
        if ((e as KeyboardEvent).key === "Enter") this.keySyncAction.click();
      },
    });
    this.keySyncError = el("div", { class: "hint hint-warn" });
    this.keySyncAction = el(
      "button",
      { class: "subtle", onclick: () => void this.runKeySync() },
      ["Back up keys"],
    );
    this.keySyncOff = el(
      "button",
      { class: "subtle", onclick: () => void this.stopKeySync() },
      ["Stop storing"],
    );
    this.keySyncMore = el("div", {}, [""]);
    this.keySyncBlock = el("div", { class: "field key-sync" }, [
      el("label", {}, ["Keys on other machines"]),
      this.keySyncHint,
      more([this.keySyncMore]),
      el("div", { class: "room-code-row" }, [this.keySyncPass, this.keySyncAction]),
      this.keySyncError,
      this.keySyncOff,
    ]);

    // The backup is told about the picker as it stands NOW, so the first
    // picker event after mount only re-seals if something has really changed.
    this.keySnapshot = this.snapshotKeys();
    this.geminiKeyPicker = new KeyPicker({
      keys: s.geminiKeys,
      provider: "Google",
      keyUrl: "https://aistudio.google.com/apikey",
      placeholder: "Gemini API key (AIza… or 53-char key)",
      onChange: () => {
        // A key added or removed while the backup is unlocked keeps the
        // church's copy current without asking for the passphrase again.
        // Silent and best-effort: this rides on an edit the operator made for
        // another reason entirely. Gated on the keys actually differing — the
        // picker fires this for "+ Add a key", Cancel, and a validation error
        // too, and each re-seal is 600k PBKDF2 rounds plus an upload.
        this.resyncKeysIfChanged();
        this.store.emit();
      },
    });
    // Setup, not an operating control: the model is part of the session's
    // setup message, so a change waits for the next Go Live. Disabled while a
    // session is up, same as the key, because a reconnect would otherwise
    // switch models under a service nobody asked to switch.
    this.modelSelect = el("select", {
      onchange: (e) => {
        s.geminiLiveModel = (e.target as HTMLSelectElement).value;
        this.store.emit();
      },
    });
    // The church runs a human stage interpreter, taking turns with the speaker.
    // This asks the model, in prose, not to translate what the interpreter has
    // already said — a second attempt at what `echoTargetLanguage: false`
    // already requests as a flag and was field-observed to ignore.
    //
    // Setup, not an operating control: it is part of the session's setup
    // message, so it takes effect at the next Go Live. And it is NOT the fix.
    // The fix is an aux send carrying only the speaker's mic, which is what the
    // Live screen says when it sees two languages on the input — so this switch
    // is written as a fact about the room, never as a remedy the operator can
    // reach for when the console warns them.
    this.interpreterInput = el("input", {
      type: "checkbox",
      ...(s.interpreterInRoom ? { checked: true } : {}),
      onchange: (e) => {
        s.interpreterInRoom = (e.target as HTMLInputElement).checked;
        this.store.emit();
      },
    });
    // The More sits outside the switch's <label>: a disclosure inside it would
    // be a click that also flips the switch.
    const interpreterBlock = el("div", { class: "switch-block" }, [
      el("label", { class: "switch-row" }, [
        this.interpreterInput,
        el("span", { class: "switch", "aria-hidden": "true" }),
        el("span", { class: "switch-copy" }, [
          el("span", { class: "switch-title" }, ["Someone also interprets out loud in the room"]),
          el("span", { class: "switch-hint" }, [
            "Asks the translator to skip what the interpreter already said. Next Go Live.",
          ]),
        ]),
      ]),
      more([
        "Turn this on if a person translates the sermon aloud (a stage interpreter) and their " +
          "voice can reach this input. The translator is then asked to skip sentences that are " +
          "already in the listeners' language, so they don't hear them twice. It only helps — it " +
          "can't remove the interpreter's voice. The real fix is to send this console the " +
          "speaker's mic alone, without the interpreter.",
      ]),
    ]);
    const glossaryField = el("div", { class: "field" }, [
      el("label", {}, ["Translation glossary (optional)"]),
      this.glossaryFileInput,
      this.glossaryDrop,
      this.glossaryState,
      el("div", { class: "row" }, [this.glossaryDownload, this.glossaryClear]),
      el("label", { class: "hint" }, [
        "Names and terms the translator should use, for every feed. Next Go Live.",
      ]),
      el("div", { class: "hint" }, ["Start from ", templateLink, " or ", churchTemplateLink, "."]),
      more([
        "A plain-text document of terminology, name renderings and scripture-reference rules, " +
          "sent to the translator at the start of every session. The church template is for " +
          "services. Edit it in any text editor and drop it back here.",
      ]),
    ]);

    this.slots = Array.from({ length: SLOT_COUNT }, (_, i) => this.buildSlot(i));
    // Feeds sit side by side rather than stacked: they're peers, and a
    // two-language service should be comparable at a glance. The walkthrough's
    // "languages" step rings the whole grid, not one feed's dropdown — the
    // thing being taught is that there are two.
    this.feedsSection = el(
      "div",
      { class: "feed-grid", "data-tour": "languages" },
      this.slots.map((c) => c.block),
    );

    // MARK: Account & key

    // The credential section. It replaced the Operator token card on
    // 2026-08-19, when the console became bring-your-own-key only, and took
    // the translation model with it on 2026-12-11 — both are "what pays for
    // and runs the translation".
    //
    // `data-tour="key"`: the walkthrough's first real step rings this whole
    // section, because "add your key" is the picker AND the line under it that
    // says where to get one.
    //
    // The prose has to be exact about where the key goes, because the block
    // beneath it offers to send a copy to the server. What travels there is
    // ciphertext sealed under a passphrase this deployment never receives —
    // so "never to us" was true until 2026-08-31 and is now a half-truth, and
    // a half-truth about a credential is the kind an operator remembers.
    const keyMore = more([
      "Translation is paid. With a key of your own it bills to your organization's Google " +
        (billingEnabled()
          ? "account; with none selected, the console runs on your included time. "
          : "account. ") +
        "The key is kept in this browser and goes straight to Google. Nothing we run " +
        "ever sees it in the clear: the only copy that can reach our servers is the " +
        "encrypted backup, sealed under a passphrase that stays with your organization.",
    ]);
    const modelField = el("div", { class: "field" }, [
      el("label", {}, ["Translation model"]),
      this.modelSelect,
      el("label", { class: "hint" }, [
        "Leave on the default unless you mean to change it. Next Go Live.",
      ]),
    ]);

    this.volumeInput = el("input", {
      type: "range",
      min: 0,
      max: 1,
      step: 0.05,
      value: s.defaultVolume,
      "aria-label": "Output volume",
      oninput: (e) => this.store.setVolume(Number((e.target as HTMLInputElement).value)),
    });
    this.volumeHeld = pointerHeld(this.volumeInput);
    this.volumeReadout = el("span", { class: "gate-readout" }, [faderLabel(s.defaultVolume)]);
    this.lineCountInput = el("input", {
      type: "number",
      min: 1,
      max: 20,
      value: s.captionLineCount,
      onchange: (e) => {
        s.captionLineCount = Number((e.target as HTMLInputElement).value);
        // Rewritten to what was actually stored — the setter clamps, and a
        // field showing 40 over a stored 20 is a lie about the Live screen.
        // Emitted so the rest of the console (and the church's synced config)
        // hears about it; this used to write storage and tell nobody.
        this.lineCountInput.value = String(s.captionLineCount);
        this.store.emit();
      },
    });
    // Setup, not an operating control: switching listener streaming off mid
    // service would cut every phone at once, so it lives here rather than on
    // the Live screen, and switching it OFF takes effect at the next Go Live.
    // Switching it ON opens the room straight away: an operator who notices
    // mid-service that phones were never enabled should not have to end the
    // session to fix it, and until 2026-11-11 the Live screen answered that
    // click with "opening…" for the rest of the service.
    this.listenersInput = el("input", {
      type: "checkbox",
      ...(s.listenersEnabled ? { checked: true } : {}),
      onchange: (e) => {
        s.listenersEnabled = (e.target as HTMLInputElement).checked;
        if (s.listenersEnabled && this.store.sessionOpen) this.store.startListeners();
        this.store.emit();
      },
    });
    // The ceiling on feeds a congregant can cause. It sits under the listener
    // switch, in Phones & QR code, because it is only ever spent by phones —
    // and unlike the Languages section it is read live, so a change applies
    // at once rather than at the next Go Live. It is a
    // number rather than a switch because the honest question is not "may
    // visitors pick their own language" but "how many at once is this church
    // willing to pay for".
    this.onDemandInput = el("input", {
      type: "number",
      min: 0,
      max: ON_DEMAND_LIMIT_MAX,
      value: s.onDemandFeedLimit,
      onchange: (e) => {
        s.onDemandFeedLimit = Number((e.target as HTMLInputElement).value);
        // Rewritten to what was actually stored: the field must never show a
        // number the console will not honour, and this one costs money.
        this.onDemandInput.value = String(s.onDemandFeedLimit);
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
      placeholder: "New code each session",
      spellcheck: false,
      autocapitalize: "characters",
      value: s.fixedRoomCode ?? "",
      onchange: (e) => void this.saveRoomCode((e.target as HTMLInputElement).value.trim()),
    });
    this.roomCodeError = el("div", { class: "hint hint-warn" });
    // The church wifi, for the second QR on the printed sheet. Optional in
    // every sense: leave the name blank and no wifi code is drawn, printed, or
    // stored. See settings.wifiSsid for what saving one actually means.
    this.wifiSsidInput = el("input", {
      type: "text",
      placeholder: "No wifi code on the sheet",
      spellcheck: false,
      value: s.wifiSsid ?? "",
      onchange: (e) => {
        s.wifiSsid = (e.target as HTMLInputElement).value;
        this.store.emit();
      },
    });
    // type=text, not password. The operator is checking a string they are about
    // to PRINT ON A WALL against the router — dots would hide exactly the typo
    // that makes the printed sheet useless, and hide nothing from anyone
    // standing at the sound desk.
    this.wifiPasswordInput = el("input", {
      type: "text",
      // The field's label goes to the network name beside it (linkFieldLabels
      // ties a label to the first control), so this one names itself.
      "aria-label": "Venue wifi password",
      placeholder: "Open network",
      spellcheck: false,
      autocapitalize: "none",
      value: s.wifiPassword,
      onchange: (e) => {
        s.wifiPassword = (e.target as HTMLInputElement).value;
        this.store.emit();
      },
    });
    // REMOTE CONTROL. A second device that mirrors this console and can drive
    // it — for the booth where the same laptop is running the slides, so the
    // one surface that answers "is the translation still working?" spends the
    // sermon behind ProPresenter.
    //
    // Off by default, and pairing is a deliberate act behind a closed
    // disclosure: revealing the code puts a key that can end the service on
    // screen, and a console is a thing people screen-share and project.
    this.remoteInput = el("input", {
      type: "checkbox",
      ...(s.remoteEnabled ? { checked: true } : {}),
      onchange: (e) => {
        s.remoteEnabled = (e.target as HTMLInputElement).checked;
        // Applied at once rather than at the next Go Live, unlike the listener
        // switch: a remote is how an operator STARTS a service, so making them
        // start one at the desk first to enable the thing that starts services
        // would be a circle.
        if (s.remoteEnabled) this.store.startRemote();
        else this.store.stopRemote();
        this.store.emit();
      },
    });
    this.remoteStatus = el("div", { class: "hint" }, [""]);
    this.remoteQr = el("div", { class: "qr-plate" });
    this.remoteManual = el("div", { class: "mono-line" }, [""]);
    this.remotePairing = el("details", {
      class: "pairing-details",
      // Drawn when the disclosure OPENS, not only when the store next changes.
      // Opening a <details> is not a state change the console hears about, so
      // without this an operator opened the panel and read an empty plate
      // until something unrelated re-rendered the screen.
      ontoggle: () => {
        if (this.remotePairing.open) this.renderPairingQr();
      },
    }, [
      el("summary", { class: "subtle-summary" }, ["Pair a device"]),
      el("div", { class: "pairing-body" }, [
        el("label", { class: "hint" }, [
          "Scan with the device's camera. Anyone who sees this code can end a session.",
        ]),
        more([
          "It opens a page that mirrors this console and can control it, so show the code " +
            "only at the desk — not on a projector or a shared screen.",
        ]),
        this.remoteQr,
        this.remoteManual,
        el(
          "button",
          {
            class: "subtle",
            onclick: () => {
              // The drawn code is now stale in the one way that matters — it
              // encodes a key nothing accepts — so it is redrawn before the
              // operator can scan it.
              this.renderedPairingUrl = null;
              this.store.unpairRemotes();
            },
          },
          ["Unpair all devices"],
        ),
        el("label", { class: "hint" }, [
          "Unpairing makes a new code. Every paired device has to scan again.",
        ]),
        more([
          "There is one code for all paired devices, which is the whole of what unpairing means here.",
        ]),
      ]),
    ]);
    this.remoteBlock = el("div", { class: "field" }, [this.remoteStatus, this.remotePairing]);

    // MARK: Layout
    //
    // One chassis, five sections in the order an operator comes to do things,
    // divided by hairlines and named by a real heading (a silkscreen stamp
    // until 2026-12-11, when Kyler asked for headings that read as headings). A side index lists them (2026-12-11):
    // the old 2×2 grid filed things by where they had fitted, and a long
    // "Preferences" column sat beside a near-empty Audio one. Inside a
    // section, two columns carry the density, so nothing stretches to the
    // viewport and no quadrant sits empty.
    const section = (
      index: number,
      hint: string,
      body: (Node | string)[],
      attrs: Record<string, string> = {},
    ): HTMLElement => {
      const { id, label } = SECTIONS[index]!;
      // Focusable by script only, so an index link can move focus here and a
      // keyboard or screen-reader user lands where the page scrolled to.
      return el(
        "section",
        {
          class: "chassis-section settings-section",
          id,
          tabindex: "-1",
          "aria-labelledby": `${id}-stamp`,
          ...attrs,
        },
        [
          el("h2", { class: "settings-heading", id: `${id}-stamp` }, [label]),
          el("p", { class: "section-hint" }, [hint]),
          ...body,
        ],
      );
    };
    const cols = (...columns: (Node | string)[][]): HTMLElement =>
      el(
        "div",
        { class: "settings-cols" },
        columns.map((c) => el("div", { class: "settings-col" }, c)),
      );

    const languages = section(1, "What listeners hear, and where each feed goes. Next Go Live.", [
      this.feedsSection,
      cols(
        [
          interpreterBlock,
        ],
        [
          glossaryField,
          el("div", { class: "field" }, [
            el("label", {}, ["Caption lines on screen"]),
            this.lineCountInput,
            el("label", { class: "hint" }, ["Rows of captions on the Live screen. Next Go Live."]),
          ]),
        ],
      ),
    ]);

    const sound = section(2, "Sound in from the desk, translation out to the room.", [
      this.deviceErrorBanner,
      this.missingBanner,
      this.liveNote,
      cols(
        [soundPath],
        [
          this.meterField,
          el("div", { class: "field" }, [
            el("label", {}, ["Output volume"]),
            el("div", { class: "gate-row fader-row" }, [this.volumeInput, this.volumeReadout]),
            el("span", { class: "hint" }, [
              `Same fader as Volume on the Live screen. Speakers get ${Math.abs(HOUSE_TRIM_DB)} dB less.`,
            ]),
            more([
              "It follows the organization's account. Speakers and the desk get the translation " +
                `${Math.abs(HOUSE_TRIM_DB)} dB below this; phones get it as shown.`,
            ]),
          ]),
        ],
      ),
    ]);

    const phones = section(3, "Let listeners hear on their own phones, and print the codes.", [
      cols(
        [
          // The headline preference gets a real switch on a raised row — the
          // whole row is the control, and ON is lit in the lamp's gold.
          el("div", { class: "switch-block" }, [
            el("label", { class: "switch-row", "data-tour": "listeners" }, [
              this.listenersInput,
              el("span", { class: "switch", "aria-hidden": "true" }),
              el("span", { class: "switch-copy" }, [
                el("span", { class: "switch-title" }, ["Listeners on their phones"]),
                el("span", { class: "switch-hint" }, [
                  "Opens a room at Go Live, or straight away if a session is running.",
                ]),
              ]),
            ]),
            // Said in the short line, not only behind More: where the audio
            // goes is a fact a church may have promised its congregation. It
            // sits under the switch it qualifies, sharing that switch's one
            // More, rather than as a second floating note with its own.
            el("span", { class: "hint relay-note" }, [
              "Phones that can't reach this laptop may get audio off-site, via Cloudflare.",
            ]),
            more([
              el("p", {}, [
                `Listeners scan the QR, or open ${joinHost()}${LISTEN_PATH} on the venue wifi and ` +
                  "enter the code shown on the Live screen. Audio goes direct to their phones over " +
                  "the local network.",
              ]),
              el("p", {}, [
                "The relay is used only when the deployment's phone relay is configured. A phone " +
                  "that cannot reach the laptop (guest wifi that isolates devices, or cellular) " +
                  "gets its audio through it instead.",
              ]),
            ]),
          ]),
          el("div", { class: "field" }, [
            el("label", {}, ["Languages started on request"]),
            this.onDemandInput,
            el("label", { class: "hint" }, [
              "Visitors can start other languages from their phones. Each one is billed.",
            ]),
            more([
              "A visitor whose language nobody configured can pick it on their phone, and this " +
                "console opens a translation for it — up to this many at once, on top of the " +
                "feeds under Languages. Each one is another session billed to your " +
                "organization's API key, and each appears on the Live screen while it runs. " +
                "Feeds are dropped again once nobody is listening. A change counts from the next " +
                "request, even mid-service; feeds already running carry on. Set 0 to offer " +
                "phones only the languages you configured.",
            ]),
          ]),
        ],
        [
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
              "Set one and the QR never changes. Blank: a new code each session.",
            ]),
            more(["So it can be printed on an agenda, a program or a sign by the door."]),
          ]),
          el("div", { class: "field" }, [
            el("label", {}, ["Venue wifi (printed sheet)"]),
            el("div", { class: "wifi-row" }, [
              el("div", {}, [
                el("span", { class: "field-caption", "aria-hidden": "true" }, ["Network"]),
                this.wifiSsidInput,
              ]),
              el("div", {}, [
                el("span", { class: "field-caption", "aria-hidden": "true" }, ["Password"]),
                this.wifiPasswordInput,
              ]),
            ]),
            el("label", { class: "hint" }, [
              "Adds a wifi QR to the printed sheet. Leave the name blank to skip it.",
            ]),
            more([
              "A visitor scans the wifi code, then the room code. A phone on the same network as " +
                "this laptop connects directly; without the relay, a phone on cellular hears " +
                "nothing — this is how they get on the network without asking anyone. When you " +
                "are signed in, the wifi follows the organization's account to any machine you " +
                "sign in on.",
            ]),
          ]),
        ],
      ),
    ]);

    // Exact on screen, not only behind More: the key itself stays here, but
    // the backup below can send an encrypted copy, and with billing on an
    // unselected key means included time rather than nothing at all.
    const account = section(
      0,
      "Translation bills to your organization's Google account" +
        (billingEnabled() ? "; with no key selected, the console runs on your included time" : "") +
        ". The key stays in this browser; at most an encrypted backup leaves.",
      [keyMore, cols([this.geminiKeyPicker.element, this.keySyncBlock], [modelField])],
      { "data-tour": "key" },
    );

    // One column: the pairing block belongs under the switch that reveals
    // it, and with the feature off there is nothing to put beside it.
    const remote = section(4, "Watch and run this console from a phone or tablet.", [
      el("div", { class: "settings-single" }, [
        el("div", { class: "switch-block" }, [
          el("label", { class: "switch-row" }, [
            this.remoteInput,
            el("span", { class: "switch", "aria-hidden": "true" }),
            el("span", { class: "switch-copy" }, [
              el("span", { class: "switch-title" }, ["Remote control from another device"]),
              el("span", { class: "switch-hint" }, [
                "Mirrors this console and can hold, resume, start and end the session.",
              ]),
            ]),
          ]),
          more([
            "Shows the meter, feeds, captions and event log. For a booth where this laptop is " +
              "also running the slides. The device talks straight to this laptop over the " +
              "local network; nothing about the event passes through our servers.",
          ]),
        ]),
        this.remoteBlock,
      ]),
    ]);

    const sections = [account, languages, sound, phones, remote];
    this.sectionEls = sections;
    const index = el(
      "nav",
      { class: "settings-index", "aria-label": "Settings sections" },
      [
        el(
          "ul",
          {},
          SECTIONS.map(({ id, label }, i) =>
            el("li", {}, [
              (this.indexLinks[i] = el(
                "a",
                {
                  href: `#${id}`,
                  onclick: (e) => {
                    // Scrolled here rather than followed: the console does not
                    // route on the hash, and a hash left in the address bar
                    // would outlive the screen it points into.
                    e.preventDefault();
                    const still =
                      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
                    const target = document.getElementById(id);
                    target?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
                    target?.focus({ preventScroll: true });
                    this.pinnedSection = i;
                    this.clickedSection = i;
                    // Armed now too, so a click that scrolls nowhere (the
                    // section is already there) still releases.
                    this.armSettle();
                    this.setCurrentSection(i);
                  },
                },
                [label],
              )),
            ]),
          ),
        ),
      ],
    );

    root.append(
      el("div", { class: "chassis settings-layout" }, [
        index,
        el("div", { class: "settings-sections" }, sections),
      ]),
    );
    window.addEventListener("scroll", this.onScroll, { passive: true });
    window.addEventListener("resize", this.onScroll, { passive: true });
    window.addEventListener("scrollend", this.settle);
    for (const type of RELEASE_EVENTS) {
      window.addEventListener(type, this.release, { passive: true });
    }
    this.markCurrentSection();
    this.update();
  }

  /// The index says which section is under the masthead: the last one whose
  /// top has scrolled up past it. At the page's bottom the sections below
  /// the line can never reach it, so there the answer is the section last
  /// picked in the index if it is still on screen, and otherwise the last
  /// section. An index click's choice holds while its own scroll runs.
  private markCurrentSection(): void {
    if (this.sectionEls.length === 0) return;
    if (this.pinnedSection !== null) {
      this.setCurrentSection(this.pinnedSection);
      return;
    }
    const line = 120;
    let current = 0;
    this.sectionEls.forEach((section, i) => {
      if (section.getBoundingClientRect().top <= line) current = i;
    });
    const onScreen = (i: number): boolean => {
      const r = this.sectionEls[i]!.getBoundingClientRect();
      return r.top < window.innerHeight && r.bottom > 0;
    };
    // Forgotten once it has left the screen, so coming back to the bottom
    // later by hand reports the bottom.
    if (this.clickedSection !== null && !onScreen(this.clickedSection)) this.clickedSection = null;
    const doc = document.documentElement;
    if (
      doc.scrollHeight > window.innerHeight &&
      window.scrollY + window.innerHeight >= doc.scrollHeight - 2
    ) {
      current =
        this.clickedSection !== null && this.clickedSection >= current
          ? this.clickedSection
          : this.sectionEls.length - 1;
    }
    this.setCurrentSection(current);
  }

  private setCurrentSection(index: number): void {
    this.indexLinks.forEach((a, i) => {
      if (i === index) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    });
  }

  /// One simultaneous feed's controls. Feed 1 is always on; feed 2 has an
  /// enable checkbox so the single-language setup stays a single dropdown.
  private buildSlot(index: number): SlotControls {
    const language = el("select", {
      onchange: (e) =>
        this.patchSlot(index, { targetLanguage: (e.target as HTMLSelectElement).value }),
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

    // No voice picker: Gemini mimics the speaker. The engines that offered a
    // fixed neural voice are gone (2026-08-20), and so is the slot's voiceId.
    const fields = el("div", {}, [
      el("div", { class: "field" }, [el("label", {}, ["Listeners hear"]), language]),
      el("div", { class: "field" }, [
        el("label", {}, ["Output"]),
        output,
        el("label", { class: "hint" }, ["Which channel of the interface this feed goes to."]),
      ]),
    ]);

    const heading = enable
      ? el("label", { class: "feed-toggle" }, [enable, ` Second language (feed ${index + 1})`])
      : el("h3", { class: "feed-title" }, [`Feed ${index + 1}`]);
    const offNote = enable
      ? el("p", { class: "feed-off" }, ["Off. Tick it to send a second language to its own output."])
      : null;

    return {
      // Same tile treatment as the Live screen's feed tiles, so a feed looks
      // like the same object whether you're configuring it or watching it run.
      block: el("div", { class: "feed tile" }, [heading, fields, ...(offNote ? [offNote] : [])]),
      fields,
      offNote,
      enable,
      language,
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

  private snapshotKeys(): string {
    const keys = this.store.settings.geminiKeys;
    return JSON.stringify({ keys: keys.list(), selectedId: keys.selectedId });
  }

  /// Re-seal the backup if, and only if, the picker's contents moved since the
  /// backup last saw them. Serialised: see `resyncInFlight`.
  private resyncKeysIfChanged(): void {
    const now = this.snapshotKeys();
    if (now === this.keySnapshot) return;
    this.keySnapshot = now;
    if (this.resyncInFlight) {
      this.resyncQueued = true;
      return;
    }
    void this.runResync();
  }

  private async runResync(): Promise<void> {
    this.resyncInFlight = true;
    try {
      do {
        this.resyncQueued = false;
        try {
          await this.store.keySync.resync();
        } catch {
          // Best-effort by design (see KeySync.resync): the stored blob is
          // stale rather than wrong, and the next real change tries again.
        }
      } while (this.resyncQueued);
    } finally {
      this.resyncInFlight = false;
    }
  }

  /// The one button, doing whatever this church's state means it should.
  private async runKeySync(): Promise<void> {
    const passphrase = this.keySyncPass.value;
    const sync = this.store.keySync;
    this.keySyncError.textContent = "";
    this.keySyncAction.disabled = true;
    // Deriving a key at 600k PBKDF2 rounds is a visible pause on a sound-desk
    // laptop, and a button that looks inert is a button an operator presses
    // again.
    this.keySyncAction.textContent = sync.status === "locked" ? "Unlocking…" : "Storing…";
    const result =
      sync.status === "locked" ? await sync.unlock(passphrase) : await sync.enable(passphrase);
    this.keySyncAction.disabled = false;
    if (result.ok) {
      this.keySyncPass.value = "";
      // Both paths leave the backup and the picker agreeing — enable sealed
      // what is here, unlock restored what was stored — so the next picker
      // event must not re-seal the same list again.
      this.keySnapshot = this.snapshotKeys();
    } else {
      this.keySyncError.textContent = result.message;
    }
    this.store.emit();
  }

  private async stopKeySync(): Promise<void> {
    const result = await this.store.keySync.disable();
    this.keySyncError.textContent = result.ok ? "" : result.message;
    this.store.emit();
  }

  /// Three states, and the copy is the feature: an operator has to be able to
  /// tell from this paragraph whether the church's keys are on this machine
  /// only, waiting to be fetched, or being kept current.
  private updateKeySync(): void {
    const signedIn = this.store.account.state.kind === "signed-in";
    this.keySyncBlock.style.display = signedIn ? "" : "none";
    if (!signedIn) return;
    const status = this.store.keySync.status;
    this.keySyncPass.style.display = status === "unlocked" ? "none" : "";
    this.keySyncAction.style.display = status === "unlocked" ? "none" : "";
    this.keySyncOff.style.display = status === "off" ? "none" : "";
    this.keySyncAction.textContent = status === "locked" ? "Unlock" : "Back up keys";
    this.keySyncPass.placeholder =
      status === "locked" ? "Key passphrase" : "Choose a passphrase";
    // The short line keeps the fact that matters at that moment on screen:
    // before a passphrase is chosen, that losing it loses the keys.
    this.keySyncHint.textContent = {
      off: "Back up keys under a passphrase. Forget it and they cannot be recovered.",
      locked: "Keys are stored. Enter the passphrase to bring them here; the console works meanwhile.",
      unlocked: "Backed up, and kept up to date as keys change.",
    }[status];
    this.keySyncMore.textContent = {
      off: "Keys stay in this browser until you choose a passphrase. Then your organization's keys travel to any machine you sign in on — encrypted here first, so we store them without being able to read them. Forget the passphrase and you would paste the key again, which is where you are now.",
      locked:
        "This organization has keys stored. Entering the passphrase brings them onto this machine. Meanwhile the console uses whatever keys this browser already has.",
      unlocked:
        "Stored for this organization. Sign in on another machine and enter the passphrase to get them there.",
    }[status];
  }

  /// The remote-control block: how many devices are on, and the pairing code
  /// when the operator has opened the disclosure.
  ///
  /// The whole block disappears when the feature is off, rather than sitting
  /// there disabled. A church that does not use this should not be reading past
  /// a pairing control every time it opens Settings — and the switch above it
  /// already says what turning it on would give them.
  private updateRemote(): void {
    const enabled = this.store.settings.remoteEnabled;
    this.remoteBlock.style.display = enabled ? "" : "none";
    if (!enabled) {
      // Closed on the way out, so re-enabling the feature does not reveal a
      // key the operator opened the panel for weeks ago.
      this.remotePairing.open = false;
      this.renderedPairingUrl = null;
      return;
    }
    const count = this.store.remoteCount;
    // An honest gap rather than a dash: "no devices" and "the room has not
    // opened" are different states, and only one of them is a problem.
    this.remoteStatus.textContent =
      this.store.remoteRoom === null
        ? "Opening the control room…"
        : count === 0
          ? "No device connected. Pair one below."
          : count === 1
            ? "1 device connected."
            : `${count} devices connected.`;
    if (this.remotePairing.open) this.renderPairingQr();
  }

  /// Drawn only while the disclosure is open, and only when the URL changed.
  /// Encoding is not free on a laptop that may be running two translation
  /// sockets, and this panel is re-read on every store update.
  private renderPairingQr(): void {
    const s = this.store.settings;
    const url = pairingUrl(pairingBase(), { room: s.remoteRoom, key: s.remoteKey });
    if (url === this.renderedPairingUrl) return;
    this.renderedPairingUrl = url;
    // A self-hosted console on this computer, with no https address for the
    // remote to open: "localhost" on a tablet is the tablet, and pairing needs
    // a secure page (remote.ts). Say how to get one instead of a dead code.
    if (
      document.querySelector('meta[name="every-tongue-join-origin"]') &&
      /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname)
    ) {
      this.remoteQr.replaceChildren();
      this.remoteQr.style.display = "none";
      this.remoteManual.textContent =
        "Pairing a remote needs an https address. Start the server with --tunnel, or run it at your own domain.";
      return;
    }
    const svg = qrElement(url);
    // Fall back to the URL in text rather than an empty plate: typing it into
    // the device once is tedious but it works, and a blank box would read as a
    // broken feature.
    if (svg) this.remoteQr.replaceChildren(svg);
    else this.remoteQr.replaceChildren();
    this.remoteQr.style.display = svg ? "" : "none";
    this.remoteManual.textContent = url;
  }

  update(): void {
    this.updateKeySync();
    const s = this.store.settings;
    // The volume follows the Live fader, the remote and a sign-in's pull.
    this.volumeReadout.textContent = faderLabel(this.store.volume);
    if (!this.volumeHeld()) this.volumeInput.value = String(this.store.volume);
    // Signing in can bring the church's wifi onto this machine. Left alone
    // while focused, so a store update mid-typing does not put back the value
    // the operator is replacing.
    if (document.activeElement !== this.wifiSsidInput) this.wifiSsidInput.value = s.wifiSsid ?? "";
    if (document.activeElement !== this.wifiPasswordInput) {
      this.wifiPasswordInput.value = s.wifiPassword;
    }
    const active = this.store.channel?.isActive ?? false;

    this.updateRemote();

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
    const modelDefault = defaultGeminiLiveModel();
    this.fillOptions(
      this.modelSelect,
      GEMINI_LIVE_MODELS.map((model) => ({
        value: model.id,
        label: model.id === modelDefault ? `${model.label} (default)` : model.label,
      })),
    );
    // An absent or unknown saved id reads as null and shows the default,
    // without writing that default back over a newer build's choice.
    this.modelSelect.value = s.geminiLiveModel ?? modelDefault;
    this.modelSelect.disabled = active;

    // Unconditional: every session is a set of feeds now. This used to be
    // gated on the engine being multi-feed.
    const slots = s.channelSlots;
    const outputOptions = outputChannelOptions(this.store.outputChannelCount);
    const languageOptions = GEMINI_TARGETS.map((t) => ({ value: t.code, label: t.name }));
    this.slots.forEach((controls, i) => {
      const slot = slots[i]!;
      if (controls.enable) {
        controls.enable.checked = slot.enabled;
        controls.enable.disabled = active;
      }
      controls.fields.style.display = slot.enabled ? "" : "none";
      if (controls.offNote) controls.offNote.style.display = slot.enabled ? "none" : "";
      controls.block.classList.toggle("is-off", !slot.enabled);

      // A stored code this build does not speak (a synced row from a newer
      // build) is shown as itself, greyed, rather than as a blank picker or a
      // silent fall-back to English that would then sync everywhere.
      this.fillOptions(
        controls.language,
        isGeminiTarget(slot.targetLanguage)
          ? languageOptions
          : [
              ...languageOptions,
              {
                value: slot.targetLanguage,
                label: `${slot.targetLanguage} — not available in this build`,
                disabled: true,
              },
            ],
      );
      controls.language.value = slot.targetLanguage;
      controls.language.disabled = active;

      this.fillOptions(controls.output, outputOptions);
      controls.output.value = slot.output;
      controls.output.disabled = active;
    });

    // The Audio card is always visible so the operator can always retry; the
    // device error and the pickers swap depending on whether access succeeded.
    // Disabled while a tone is in flight: the tone is long enough now that an
    // operator who hasn't heard it yet WILL click again, and overlapping runs
    // raced each other's verdict onto the shared result line.
    //
    // Also disabled while a session is live. The tone goes down the real
    // output path — that is the whole point of it — and during a service the
    // real output path ends in the congregation's headsets. A setup control
    // that can beep into a sermon is a live control in disguise (PRODUCT.md:
    // live and setup controls do not mix). The reason is on the button, not
    // only in its greyness, because a disabled control with no word beside
    // it reads as broken rather than as deliberately held.
    const liveHold = "Not while a session is live — the tone would play into the listeners' feed.";
    this.audioTestButton.disabled = this.store.audioTestRunning || active;
    this.audioTestButton.title = active ? liveHold : "";
    const targets = this.store.audioTestTargets;
    this.audioTestTargetField.style.display = targets.length > 0 ? "" : "none";
    this.fillOptions(this.audioTestTargetSelect, targets);
    // A choice whose feed has since moved or been switched off plays on every
    // output (toneTargets), so the picker shows it as exactly that.
    this.audioTestTargetSelect.value = targets.some((t) => t.value === this.store.audioTestTarget)
      ? this.store.audioTestTarget
      : (targets[0]?.value ?? "");
    this.audioTestTargetSelect.disabled = this.store.audioTestRunning || active;
    // The reason is written on the result line while the hold is on, not only
    // in the tooltip: a tooltip never shows on touch, and a state with no word
    // beside it is the one thing DESIGN.md does not allow.
    const testResult = active ? liveHold : this.store.audioTestResult;
    this.audioTestResult.style.display = testResult ? "" : "none";
    this.audioTestResult.textContent = testResult ?? "";
    this.audioTestResult.className = `test-result ${
      active ? "held" : testResult?.startsWith("✗") ? "bad" : "good"
    }`;

    const hasDevices = this.store.devices !== null;
    this.deviceErrorBanner.style.display = this.store.deviceError ? "" : "none";
    this.deviceErrorBanner.textContent = this.store.deviceError ?? "";
    this.deviceFields.style.display = hasDevices ? "" : "none";
    this.meterField.style.display = hasDevices ? "" : "none";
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

      const outCount = this.store.outputChannelCount;
      // Thirty-two outputs is the ceiling being hit. Two inputs is also every
      // ordinary stereo interface, which needs no warning, and a large Dante
      // device shows as 2 in / 32 out, so the outputs tell the two apart.
      const atLimit = outCount >= BROWSER_OUTPUT_CHANNELS;
      this.channelLimitHint.textContent =
        `The browser sees ${count} input and ${outCount} output channel${outCount === 1 ? "" : "s"}.` +
        (atLimit ? " That may be fewer than the interface has." : "");
      this.channelLimitMore.style.display = atLimit ? "" : "none";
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
  private fillOptions(
    select: HTMLSelectElement,
    options: { value: string; label: string; disabled?: boolean }[],
  ): void {
    const want = options.map((o) => `${o.value}\u0000${o.label}${o.disabled ? "\u0000-" : ""}`).join("|");
    if (select.dataset.options === want) return;
    select.dataset.options = want;
    select.replaceChildren(
      ...options.map((o) => {
        const option = el("option", { value: o.value }, [o.label]);
        if (o.disabled) option.disabled = true;
        return option;
      }),
    );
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
    window.removeEventListener("scroll", this.onScroll);
    window.removeEventListener("resize", this.onScroll);
    window.removeEventListener("scrollend", this.settle);
    for (const type of RELEASE_EVENTS) window.removeEventListener(type, this.release);
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.pinnedSection = null;
    this.clickedSection = null;
    if (this.spyFrame) cancelAnimationFrame(this.spyFrame);
    this.spyFrame = 0;
    this.meter.onLevel = null;
    this.meter.detach();
    this.root.replaceChildren();
  }
}
