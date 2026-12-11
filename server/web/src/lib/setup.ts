import { billingEnabled } from "./site";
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

/// The level at which the meter is reporting a send, not a room. Chosen above
/// the −55…−40 dBFS band OPERATOR-NOTES puts a church's noise floor in, and far
/// below where speech peaks (−20…−6), so HVAC rumble cannot tick this step
/// green while the aux send is still muted at the desk.
export const SPEECH_LEVEL_DBFS = -40;

/// Where this console's translation is billed, and therefore whether it can
/// run at all. One option: `own-key`, the church's own provider account, whose
/// key goes straight to the provider and never touches our server.
///
/// There used to be a second — `shared-token`, this deployment's built-in
/// provider key unlocked by a passphrase read aloud to volunteers. It was
/// removed on 2026-08-19. It could not be revoked for one church without
/// breaking every church, and it billed a card that belonged to none of them,
/// so it was always going to be retired; keeping it also meant a church could
/// reach Go Live without ever facing the one question this product cannot
/// answer for them, which is whose account pays for the translation.
/// Whose translation a session runs on: the organization's own Google key, or
/// the included time it holds with us (trial, Event Pass, Managed plan).
export type Credential = "own-key" | "included" | null;

/// How much included time one session buys, in minutes. PAIRED with
/// SLICE_SECONDS in api/gemini-token.ts, which cannot be imported from here
/// (setup.test.ts reads that file and holds the two together).
export const INCLUDED_SLICE_MINUTES = 10;

/// Included translation time, as the console knows it from the account. Null
/// when nobody is signed in — included time belongs to an organization.
export interface IncludedTime {
  /// Seconds of one-language translation left.
  seconds: number;
  /// The organization has never had its trial; the first session grants it.
  trialAvailable: boolean;
}

/// What restarting a feed on included time would take from the balance, as
/// far as the console can tell: a whole slice, the last of the balance (the
/// server sells a short slice when that is all there is), or nothing because
/// nothing is left — and then the feed stops instead of restarting, so the
/// word asks about that. A balance that is not known (signed out, or not read
/// yet) and a trial not yet granted (the server grants it on the request)
/// both read as a whole slice.
///
/// Minutes are counted the way `formatIncluded` counts them, so the button
/// and the KEY line on the same screen never give two readings of one balance.
///
/// The balance is the console's last reading of it, so this is what to SHOW
/// before a restart, never a reason to refuse one: time bought on another
/// device a minute ago is not in it yet.
///
/// `stopped` is a feed that is not translating (failed, or stuck on its way
/// up). With nothing left
/// there is nothing a restart could stop, and it is the one press that brings
/// the language back once time has been added — so the word offers that.
export function restartCost(
  included: IncludedTime | null | undefined,
  stopped = false,
): {
  word: string;
  detail: string;
} {
  const whole = {
    word: `Use ${INCLUDED_SLICE_MINUTES} min?`,
    detail: `This may use up to ${INCLUDED_SLICE_MINUTES} minutes of included time.`,
  };
  if (!included || included.trialAvailable) return whole;
  if (included.seconds <= 0) {
    if (stopped) {
      return {
        word: "Retry?",
        detail: "No included time is showing as left: this language probably will not start unless time has been added.",
      };
    }
    return {
      word: "Stop it?",
      detail: "No included time is left: restarting will stop this language unless time has been added.",
    };
  }
  const minutes = Math.floor(included.seconds / 60);
  if (minutes >= INCLUDED_SLICE_MINUTES) return whole;
  if (minutes < 1) {
    return { word: "Use <1 min?", detail: "This may use the last of the included time, under a minute." };
  }
  const unit = minutes === 1 ? "minute" : "minutes";
  return {
    word: `Use ${minutes} min?`,
    detail: `This may use the last ${minutes} ${unit} of included time.`,
  };
}

/// "27 min", "1 h 05 min" — what the console and remote say is left.
export function formatIncluded(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

/// The Live screen's KEY line: which account this session bills to, and — on
/// included time — how much of it is left.
///
/// The balance was only ever on the Setup screen, which nobody is looking at
/// during a service; the operator's first question once they are live on the
/// trial is "how long have I got", and the answer was two taps away.
///
/// Included time is paid for ten minutes at a time, up front, so a running
/// session can honestly read "0 min left": it is translating on the slice it
/// already took, and there is no more behind it.
export function keyLine(opts: {
  /// The selected key's name, or null when none is selected.
  ownKeyName: string | null;
  included?: IncludedTime | null;
  active: boolean;
}): string {
  if (opts.ownKeyName !== null) return `KEY · ${opts.ownKeyName}`;
  const included = opts.included;
  if (included && (included.seconds > 0 || opts.active)) {
    return `KEY · Included time · ${formatIncluded(included.seconds)} left`;
  }
  if (included?.trialAvailable) return "KEY · Included time · 30 min trial";
  return opts.active ? "KEY · Included time" : "KEY · No key";
}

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
  /// The control that satisfies an unmet step, carried by the step itself so
  /// the screen puts it where the problem is named. A step that only told the
  /// volunteer which other screen to go to made the newest person in the booth
  /// learn the console's layout before they could finish a soundcheck.
  action?: SetupAction;
  /// What was measured, on a step that completes on evidence: the level the
  /// meter saw. Never on a step that is merely configured.
  proof?: string;
  state: StepState;
}

export type SetupAction = "refresh-devices" | "test-output";

/// A flattened reading of settings + probed device state. Flat and plain so
/// the rules below can be unit-tested without a store, an AudioContext, or a
/// browser — the same reason `router.ts` keeps its guard pure.
export interface SetupSnapshot {
  /// A named key is saved AND selected for this engine's provider.
  hasOwnKey: boolean;
  /// Included time with us, when signed in. Optional so snapshots that predate
  /// it (tests, the remote's mirror) read as "none".
  included?: IncludedTime | null;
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
  /// The loudest level the meter has seen, for the step's proof line. Optional
  /// so snapshots that predate it (tests, the remote's mirror) carry none.
  inputPeakDbfs?: number | null;
  /// Result of the last "Test audio output" run, or null if it has not been
  /// run since this page loaded. Deliberately not persisted — a pass from last
  /// Sunday says nothing about today's cabling.
  /// "muted": the test refused because the volume fader is at mute — a
  /// different fix from a failed device, so it is kept apart.
  outputTest: "pass" | "fail" | "muted" | null;
  /// With several outputs, the ones a tone has not reached yet — named only
  /// once at least one has, so the step can say "half done" instead of "not
  /// tested". "pass" above needs every output, not just the last one beeped.
  untestedOutputs: string[];
  listenersEnabled: boolean;
  fixedRoomCode: string | null;
}

/// The church's own key is the whole answer: it reaches the provider directly,
/// which is why a church with its own account needs nothing at all from us to
/// go live — including on a Sunday when our servers are down.
export function credentialFor(snapshot: {
  hasOwnKey: boolean;
  included?: IncludedTime | null;
}): Credential {
  // The organization's own key always wins: it is what they chose, and it
  // never spends included time they may be saving for an event.
  if (snapshot.hasOwnKey) return "own-key";
  const included = snapshot.included;
  if (included && (included.seconds > 0 || included.trialAvailable)) return "included";
  return null;
}

/// The one hard gate. Everything else on the checklist can be wrong in a way
/// the operator can hear and correct; without a credential there is nothing to
/// hear, so this is what Go Live and the screen guard both ask.
export function canOperate(snapshot: {
  hasOwnKey: boolean;
  included?: IncludedTime | null;
}): boolean {
  return credentialFor(snapshot) !== null;
}

const DEFAULT_INPUT = "System default input";
const DEFAULT_OUTPUT = "System default output";

function credentialStep(snapshot: SetupSnapshot): SetupStep {
  if (credentialFor(snapshot) === "own-key") {
    return {
      id: "credential",
      stamp: "Account",
      value: "Your organization's own API key",
      fix: null,
      state: "done",
    };
  }
  if (credentialFor(snapshot) === "included") {
    const included = snapshot.included!;
    return {
      id: "credential",
      stamp: "Account",
      value:
        included.seconds > 0
          ? `Included translation · ${formatIncluded(included.seconds)} left`
          : "Included translation · 30 min trial (per language)",
      fix: null,
      state: "done",
    };
  }
  // With billing off nobody is sold time, so an organization that never had
  // any is simply one without a key (below), not one that "used it up".
  if (snapshot.included && snapshot.included.seconds <= 0 && billingEnabled()) {
    return {
      id: "credential",
      stamp: "Account",
      value: "Included time used up",
      fix: "Add your organization's own Google AI key in Settings → Account & key, or ask us for an Event Pass or a Managed plan.",
      state: "todo",
    };
  }
  // Names the provider and where to get the key, because "add an API key" sends
  // someone to the wrong website half the time. One provider to name now that
  // Gemini is the only engine.
  return {
    id: "credential",
    stamp: "Account",
    value: "No API key",
    fix: "Translation is paid, and it bills to your organization's own Google AI Studio account. Add the key in Settings → Account & key.",
    state: "todo",
  };
}

function languagesStep(snapshot: SetupSnapshot): SetupStep {
  const none = snapshot.languages.length === 0;
  return {
    id: "languages",
    stamp: "Languages",
    value: none ? "None chosen" : snapshot.languages.join(" · "),
    fix: none ? "Choose what the console speaks in Settings → Languages." : null,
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
    ...(snapshot.devicesAvailable ? {} : { action: "refresh-devices" as const }),
    ...(snapshot.inputHasSignal && typeof snapshot.inputPeakDbfs === "number"
      ? { proof: `heard at ${Math.round(snapshot.inputPeakDbfs)} dBFS` }
      : {}),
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
      snapshot.outputTest === "muted"
        ? "The volume fader is at mute, so the test tone had nothing to play. Raise it, then send the tone again."
        : snapshot.outputTest === "fail"
          ? "The test tone failed. Check the device and its channel in Settings → Sound, then send it again."
          : snapshot.untestedOutputs.length > 0
            ? `Not tested yet on ${snapshot.untestedOutputs.join(", ")}. Send the test tone — every output beeps at once, so check each headset hears it.`
            : "Not tested yet. Send the test tone and listen for the beep.",
    action: "test-output",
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
        ? "A printed sign cannot carry a code that changes. Set a permanent code in Settings → Phones & QR code if you want one."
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
