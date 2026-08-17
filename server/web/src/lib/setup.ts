/// What a console still needs before it can carry a service, derived from the
/// configuration rather than remembered.
///
/// The console was built for a booth where the person who set it up is in the
/// room. It is now going to churches where nobody has seen it before, and
/// PRODUCT.md's operator "is sometimes not the same person two weeks running" —
/// so the machine has to be able to say what is missing, in signal order, to
/// someone who has never opened it.
///
/// Nothing here is a wizard and nothing is a stored "I clicked next" flag: a
/// checklist that remembers being satisfied starts lying the moment an
/// interface is unplugged. Every step is recomputed from the real settings and
/// the real devices, so it is as true on the fiftieth Sunday as on the first.
///
/// Each step reads like the Live rail's tiles rather than like a paragraph: a
/// stamp, the VALUE that is true right now, a state word — and an instruction
/// only when something is actually wrong. A row that is satisfied says so and
/// then shuts up, so the screen empties out as the console gets ready and what
/// is left is exactly what still needs a hand.

import type { Engine } from "./settings";

/// The level at which the meter is reporting a send, not a room. Chosen above
/// the −55…−40 dBFS band OPERATOR-NOTES puts a church's noise floor in, and far
/// below where speech peaks (−20…−6), so HVAC rumble cannot tick this step
/// green while the aux send is still muted at the desk.
export const SPEECH_LEVEL_DBFS = -40;

/// Where this console's translation is billed, and therefore whether it can
/// run at all. `own-key` is the church's own provider account (the key goes
/// straight to the provider and never touches our server); `shared-token` is
/// the deployment's built-in key, reached with the operator passphrase.
export type Credential = "own-key" | "shared-token" | null;

/// `done` and `todo` are the required spine. `optional` is a step the console
/// runs fine without (listeners on phones) — shown, never blocking, because a
/// step that nags is a step an operator learns to read past.
export type StepState = "done" | "todo" | "optional";

export type SetupStepId = "credential" | "languages" | "input" | "output" | "listeners";

export interface SetupStep {
  id: SetupStepId;
  /// The faceplate stamp, in the console's silkscreen register.
  stamp: string;
  /// What is true right now, as short as the Live rail says it: a device name,
  /// a language, the account the money comes from. Never advice.
  value: string;
  /// What would make this step true — present only when it is not. This is
  /// where the explanation lives, so a first run reads as instructions and a
  /// ready console reads as a status list.
  fix: string | null;
  state: StepState;
}

/// A flattened reading of settings + probed device state. Flat and plain so
/// the rules below can be unit-tested without a store, an AudioContext, or a
/// browser — the same reason `router.ts` keeps its guard pure.
export interface SetupSnapshot {
  engine: Engine;
  /// A named key is saved AND selected for this engine's provider.
  hasOwnKey: boolean;
  /// The shared operator passphrase is saved in this browser.
  hasToken: boolean;
  /// The languages this console will actually speak on Go Live.
  languages: string[];
  /// Whether the browser has let us enumerate audio devices yet. False on a
  /// console where nobody has granted microphone access — the state every
  /// fresh install is in, and the reason the device pickers are not on screen.
  devicesAvailable: boolean;
  /// Device labels as the picker shows them; null when nothing is chosen and
  /// the browser's default would be used.
  inputDeviceLabel: string | null;
  outputDeviceLabel: string | null;
  /// The input meter has seen signal this session. Proof, not configuration:
  /// a device can be selected correctly and still be carrying nothing.
  inputHasSignal: boolean;
  /// Result of the last "Test audio output" run, or null if it has not been
  /// run since this page loaded. Deliberately not persisted — a pass from last
  /// Sunday says nothing about today's cabling.
  outputTest: "pass" | "fail" | null;
  listenersEnabled: boolean;
  fixedRoomCode: string | null;
}

/// Azure has no bring-your-own-key path (its key lives on the server and is
/// exchanged for a short-lived token), so on Azure the passphrase is the only
/// credential there is. On OpenAI and Gemini the church's own key wins, and
/// wins completely: it reaches the provider directly, which is why a church
/// with its own account needs nothing else from us to go live.
export function credentialFor(snapshot: {
  engine: Engine;
  hasOwnKey: boolean;
  hasToken: boolean;
}): Credential {
  if (snapshot.engine !== "azure" && snapshot.hasOwnKey) return "own-key";
  return snapshot.hasToken ? "shared-token" : null;
}

/// The one hard gate. Everything else on the checklist can be wrong in a way
/// the operator can hear and correct; without a credential there is nothing to
/// hear, so this is what Go Live and the screen guard both ask.
export function canOperate(snapshot: {
  engine: Engine;
  hasOwnKey: boolean;
  hasToken: boolean;
}): boolean {
  return credentialFor(snapshot) !== null;
}

const DEFAULT_INPUT = "System default input";
const DEFAULT_OUTPUT = "System default output";

function credentialStep(snapshot: SetupSnapshot): SetupStep {
  const credential = credentialFor(snapshot);
  if (credential === "own-key") {
    return {
      id: "credential",
      stamp: "Account",
      value: "This church's own API key",
      fix: null,
      state: "done",
    };
  }
  if (credential === "shared-token") {
    return {
      id: "credential",
      stamp: "Account",
      value: "Built-in key, unlocked by the operator passphrase",
      fix: null,
      state: "done",
    };
  }
  return {
    id: "credential",
    stamp: "Account",
    value: "No key and no passphrase",
    fix:
      snapshot.engine === "azure"
        ? "Azure runs on the built-in key only. Save the operator passphrase in Settings."
        : "Translation is paid. Add this church's own API key in Settings, or save the operator passphrase to use the built-in one.",
    state: "todo",
  };
}

function languagesStep(snapshot: SetupSnapshot): SetupStep {
  const none = snapshot.languages.length === 0;
  return {
    id: "languages",
    stamp: "Languages",
    value: none ? "None chosen" : snapshot.languages.join(" · "),
    fix: none ? "Choose what the console speaks in Settings → Translation." : null,
    state: none ? "todo" : "done",
  };
}

function inputStep(snapshot: SetupSnapshot): SetupStep {
  // A chosen device is configuration; signal on the meter is proof. The step
  // only completes on proof, because "the right device, carrying nothing" is
  // exactly the failure that costs a congregation its translation quietly.
  return {
    id: "input",
    stamp: "Sound in",
    value: snapshot.devicesAvailable
      ? (snapshot.inputDeviceLabel ?? DEFAULT_INPUT)
      : "No audio devices yet",
    // Saying "no signal, talk into the microphone" to a console that has not
    // been allowed to SEE a microphone sends someone to check their cabling
    // over a browser permission.
    fix: !snapshot.devicesAvailable
      ? "The browser has not been allowed to use audio devices. Press Refresh devices and accept the prompt."
      : snapshot.inputHasSignal
        ? null
        : "No signal yet. Talk into the microphone the desk is sending and watch the meter below.",
    state: snapshot.inputHasSignal ? "done" : "todo",
  };
}

function outputStep(snapshot: SetupSnapshot): SetupStep {
  const device = snapshot.outputDeviceLabel ?? DEFAULT_OUTPUT;
  if (snapshot.outputTest === "pass") {
    // "Sent", never "heard": the console pushed a beep down the real playback
    // path and nothing errored, which is all it can honestly know. Whether it
    // reached the room is the operator's ears' job, and a checklist that
    // claimed otherwise would be the silent failure this product prevents.
    return { id: "output", stamp: "Sound out", value: `${device} · tone sent`, fix: null, state: "done" };
  }
  return {
    id: "output",
    stamp: "Sound out",
    value: device,
    fix:
      snapshot.outputTest === "fail"
        ? "The test tone failed. Check the device and its channel in Settings → Audio."
        : "Not tested yet. Run Test audio output in Settings → Audio and listen for the beep.",
    state: "todo",
  };
}

function listenersStep(snapshot: SetupSnapshot): SetupStep {
  const value = !snapshot.listenersEnabled
    ? "Off · headsets from the desk"
    : snapshot.fixedRoomCode
      ? `On · permanent code ${snapshot.fixedRoomCode}`
      : "On · new code each service";
  return {
    id: "listeners",
    stamp: "Phones",
    value,
    // Never a fix: this step is a choice, and the one thing worth saying is
    // the consequence a church cannot see from the setting's name.
    fix:
      snapshot.listenersEnabled && !snapshot.fixedRoomCode
        ? "A printed sign cannot carry a code that changes. Set a permanent code in Settings → Preferences if you want one."
        : null,
    state: "optional",
  };
}

/// The whole checklist, in signal order — account, then what it speaks, then
/// sound in, sound out, and finally the phones. Signal order because that is
/// the order a fault travels in, and an operator who learns this list learns
/// the machine.
export function setupSteps(snapshot: SetupSnapshot): SetupStep[] {
  return [
    credentialStep(snapshot),
    languagesStep(snapshot),
    inputStep(snapshot),
    outputStep(snapshot),
    listenersStep(snapshot),
  ];
}

/// Every required step satisfied. Optional steps never hold this back.
export function isReady(steps: readonly SetupStep[]): boolean {
  return steps.every((step) => step.state !== "todo");
}

/// How far along the required spine the console is, for the count the band
/// prints.
export function requiredProgress(steps: readonly SetupStep[]): { done: number; total: number } {
  const required = steps.filter((step) => step.state !== "optional");
  return { done: required.filter((step) => step.state === "done").length, total: required.length };
}

/// The stamps still waiting, lowercased for the band's one-line summary.
export function remainingStamps(steps: readonly SetupStep[]): string[] {
  return steps.filter((step) => step.state === "todo").map((step) => step.stamp.toLowerCase());
}
