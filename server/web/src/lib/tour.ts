/// The first-run walkthrough: what to say, where to point, and what counts as
/// having done it.
///
/// The Setup screen answers "is this console ready?" — a question an operator
/// asks every Sunday. It turned out to be the wrong answer to a different
/// question, "I have never seen this before, what do I do?", which is asked
/// once by someone who does not yet know what any of the words mean. A status
/// board expects you to already know how to satisfy it.
///
/// So this walks the real Settings screen one step at a time and points at the
/// actual control — not a parallel wizard with its own copies of the fields.
/// A tutorial that builds a second interface teaches the second interface;
/// this one teaches the console, and when it ends the operator has already
/// used every control they will need.
///
/// The step list is pure so the sequencing — what is skipped, what comes next,
/// when it is finished — is testable without a DOM.

import type { SetupSnapshot } from "./setup";
import { credentialFor } from "./setup";

export interface TourStep {
  id: string;
  /// Which screen must be showing before this step can point at anything.
  screen: "settings" | "live";
  /// `data-tour` value of the element to highlight. Null anchors the card to
  /// the middle of the screen — used for the welcome and the closing step,
  /// which are about the whole console rather than one control.
  target: string | null;
  title: string;
  body: string;
  /// Already true, so the step is skipped on the way forward. A church that
  /// arrives half-configured should not be walked through what it has done.
  satisfied: (snapshot: SetupSnapshot) => boolean;
}

/// Steps in the order a service travels: pay for it, choose what it speaks,
/// get sound in, get sound out, then the optional phones.
export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "welcome",
    screen: "settings",
    target: null,
    title: "Let's set up your console",
    body: "Five things, in the order sound travels through the desk. Everything here is the real console — nothing you do in this walkthrough is practice.",
    satisfied: () => false,
  },
  {
    id: "key",
    screen: "settings",
    target: "key",
    title: "Add your API key",
    // "Never touches our server" has to stay true alongside the key backup
    // one card down: only ciphertext ever travels, sealed under a passphrase
    // the deployment never receives. So the promise is about the key itself.
    body: "Translation is a paid service, billed by the provider to whoever owns the key. Add your organization's own key here and it goes straight to them — nobody running this console ever sees it. No key yet? The line under this field links straight to where your provider hands them out — about five minutes, and Google's is free to start.",
    satisfied: (s) => credentialFor(s) !== null,
  },
  {
    id: "languages",
    screen: "settings",
    target: "languages",
    title: "Choose what it speaks",
    body: "The languages your listeners hear, one feed each. The speaker's language is detected automatically, so there is nothing to set for it. Add another language for each group in the room — each one is its own billed session.",
    // Never skipped: there is always a default, and a church that never looks
    // at this ends up broadcasting whatever it happened to ship with.
    satisfied: () => false,
  },
  {
    id: "mic",
    screen: "settings",
    target: "device-access",
    title: "Let the browser hear your desk",
    body: "Press Refresh devices and accept the prompt. Browsers will not even list audio hardware until a page has been allowed to use it — so until you do, the device pickers below stay empty and nothing here can find your interface.",
    satisfied: (s) => s.devicesAvailable,
  },
  {
    id: "input",
    screen: "settings",
    target: "input",
    title: "Sound in, from the desk",
    body: "Pick the interface carrying an aux send from your mixing desk — the speaker's microphone. This is the same board you already run.",
    satisfied: (s) => s.inputHasSignal,
  },
  {
    id: "meter",
    screen: "settings",
    target: "meter",
    title: "Check it is really arriving",
    body: "Talk into that microphone and watch this meter move. A device can be selected correctly and still be carrying nothing — that is the failure nobody notices until the service has started.",
    satisfied: (s) => s.inputHasSignal,
  },
  {
    id: "output",
    screen: "settings",
    target: "output",
    title: "Sound out, to your listeners",
    body: "Where the translated voice goes: headset transmitters, a stream mix, or a channel of your interface.",
    satisfied: (s) => s.outputTest === "pass",
  },
  {
    id: "test-tone",
    screen: "settings",
    target: "test-tone",
    title: "Prove it with a beep",
    body: "This sends a test tone down the real path a service will use. If you do not hear it, the wiring is wrong — and it is much better to find that now.",
    satisfied: (s) => s.outputTest === "pass",
  },
  {
    id: "listeners",
    screen: "settings",
    target: "listeners",
    title: "Phones are always on",
    body: "Listeners can use their own phones instead of a headset: every Go Live opens a room, and they scan its code from the Live screen. Set a permanent code here if you want to print it.",
    // Optional, and a church on headsets is fully set up — but it is shown
    // once, because nobody discovers a feature they were never told about.
    satisfied: () => false,
  },
  {
    id: "done",
    screen: "settings",
    target: null,
    title: "That's the whole setup",
    body: "The Setup tab now shows this as a checklist you can re-read before any service — it re-checks itself every time, so it tells you the truth on the day rather than what was true today.",
    satisfied: () => false,
  },
];

/// The steps this console still needs walking through. `satisfied` prunes the
/// ones a half-configured church has already done, so a returning operator is
/// not marched past their own working setup.
export function remainingSteps(
  snapshot: SetupSnapshot,
  steps: readonly TourStep[] = TOUR_STEPS,
): TourStep[] {
  return steps.filter((step) => !step.satisfied(snapshot));
}

/// Whether a console has enough set up that the walkthrough would be noise.
/// Used to decide whether it starts on its own — never to prevent someone
/// asking for it.
export function shouldOfferTour(snapshot: SetupSnapshot): boolean {
  return credentialFor(snapshot) === null;
}
