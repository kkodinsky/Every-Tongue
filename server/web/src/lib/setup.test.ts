import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  INCLUDED_SLICE_MINUTES,
  restartCost,
  canOperate,
  credentialFor,
  formatIncluded,
  isReady,
  keyLine,
  requiredProgress,
  setupSteps,
  type SetupSnapshot,
} from "./setup";

const snapshot = (overrides: Partial<SetupSnapshot> = {}): SetupSnapshot => ({
  hasOwnKey: true,
  languages: ["Russian"],
  devicesAvailable: true,
  inputDeviceLabel: "Dante Virtual Soundcard",
  outputDeviceLabel: "Dante Virtual Soundcard",
  inputHasSignal: true,
  outputTest: "pass",
  untestedOutputs: [],
  fixedRoomCode: null,
  ...overrides,
});

const step = (s: SetupSnapshot, id: string) => setupSteps(s).find((x) => x.id === id)!;

describe("credentials", () => {
  it("names the church's own key as the credential", () => {
    expect(credentialFor({ hasOwnKey: true })).toBe("own-key");
  });

  // The whole point of the bring-your-own-billing path: a church with its own
  // OpenAI account must not need a passphrase that only unlocks ours.
  it("lets a church operate on nothing but its own key", () => {
    expect(canOperate({ hasOwnKey: true })).toBe(true);
  });

  // Every remaining engine reaches its provider directly, so a saved key is
  // always a real credential. Azure was the exception and it is gone.
  it("treats an own key as the credential", () => {
    expect(canOperate({ hasOwnKey: true })).toBe(true);
    expect(credentialFor({ hasOwnKey: true })).toBe("own-key");
  });

  // The passphrase used to be a second way in, and its removal on 2026-08-19
  // is the whole point of this assertion: no key means no credential, with
  // nothing behind it to quietly pick up the bill.
  it("cannot operate without a key", () => {
    expect(canOperate({ hasOwnKey: false })).toBe(false);
    expect(credentialFor({ hasOwnKey: false })).toBeNull();
  });

  // Included time is the only thing besides an own key that can run a feed,
  // and only while there is time (or a trial) to spend. Signed out: none.
  it("runs on included time without a key, and only while there is time", () => {
    expect(credentialFor({ hasOwnKey: false, included: { seconds: 1200, trialAvailable: false } })).toBe("included");
    expect(credentialFor({ hasOwnKey: false, included: { seconds: 0, trialAvailable: true } })).toBe("included");
    expect(canOperate({ hasOwnKey: false, included: { seconds: 0, trialAvailable: false } })).toBe(false);
    expect(canOperate({ hasOwnKey: false, included: null })).toBe(false);
  });

  // A key the organization chose always wins over time it may be saving.
  it("prefers the organization's own key to included time", () => {
    expect(credentialFor({ hasOwnKey: true, included: { seconds: 3600, trialAvailable: false } })).toBe("own-key");
  });

  it("says how much included time is left, and what to do when it runs out", () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const left = step(snapshot({ hasOwnKey: false, included: { seconds: 1650, trialAvailable: false } }), "credential");
    expect(left.state).toBe("done");
    expect(left.value).toBe("Included translation · 27 min left");
    const trial = step(snapshot({ hasOwnKey: false, included: { seconds: 0, trialAvailable: true } }), "credential");
    expect(trial.value).toContain("30 min trial");
    const out = step(snapshot({ hasOwnKey: false, included: { seconds: 0, trialAvailable: false } }), "credential");
    expect(out.state).toBe("todo");
    expect(out.fix).toContain("own Google AI key");
    expect(formatIncluded(3900)).toBe("1 h 05 min");
  });

  // The instruction has to name the account a church actually needs to open.
  // One provider to name since 2026-08-20, and naming it is the point: "add an
  // API key" sends someone to the wrong website half the time.
  it("names the provider the church needs an account with", () => {
    const fix = setupSteps(snapshot({ hasOwnKey: false })).find((s) => s.id === "credential")!.fix;
    expect(fix).toContain("Google AI Studio");
    expect(fix).toContain("Settings");
  });
});

describe("setup steps", () => {
  it("is ready when every required step is satisfied", () => {
    expect(isReady(setupSteps(snapshot()))).toBe(true);
  });

  it("names the account a session bills to", () => {
    expect(step(snapshot({ hasOwnKey: true }), "credential").value).toContain("own API key");
    expect(step(snapshot({ hasOwnKey: false }), "credential").value).toBe("No API key");
  });

  // A selected device proves nothing — "the right device, carrying nothing" is
  // the failure that costs a congregation its translation without a sound.
  it("holds sound-in open until the meter has actually seen signal", () => {
    const s = snapshot({ inputHasSignal: false });
    expect(step(s, "input").state).toBe("todo");
    expect(isReady(setupSteps(s))).toBe(false);
  });

  it("holds sound-out open until the test tone comes back", () => {
    expect(step(snapshot({ outputTest: null }), "output").state).toBe("todo");
    expect(step(snapshot({ outputTest: "fail" }), "output").state).toBe("todo");
    expect(step(snapshot({ outputTest: "fail" }), "output").fix).toContain("failed");
    expect(step(snapshot({ outputTest: "muted" }), "output").state).toBe("todo");
    expect(step(snapshot({ outputTest: "muted" }), "output").fix).toContain("Raise it");
    // Two feeds, one beeped: the step names the output still owed a tone.
    const partial = step(snapshot({ outputTest: null, untestedOutputs: ["ch 3 mono"] }), "output");
    expect(partial.state).toBe("todo");
    expect(partial.fix).toContain("ch 3 mono");
  });

  // The console pushed a beep and nothing errored. It cannot know the room
  // heard it, and claiming so would be the exact silent failure this product
  // is built to make impossible.
  it("claims the tone was sent, never that it was heard", () => {
    const value = step(snapshot({ outputTest: "pass" }), "output").value;
    expect(value).toContain("tone sent");
    expect(value).not.toContain("heard");
  });

  it("reports the devices by the name the picker shows", () => {
    expect(step(snapshot(), "input").value).toContain("Dante Virtual Soundcard");
    expect(step(snapshot({ inputDeviceLabel: null }), "input").value).toContain("default input");
  });

  // Telling someone to talk into a microphone the browser has not been allowed
  // to SEE sends them to check cabling over a permission dialog.
  it("blames the permission, not the wiring, when no devices are listed", () => {
    const s = snapshot({ devicesAvailable: false, inputHasSignal: false });
    expect(step(s, "input").fix).toContain("not been allowed");
    expect(step(s, "input").fix).not.toContain("Talk into");
    expect(step(s, "input").value).toBe("No audio devices yet");
  });

  // Phones are a choice, not a requirement — a church on headsets is fully set
  // up, and a row that nags is a row an operator learns to read past.
  it("never blocks readiness on the phones step", () => {
    expect(step(snapshot(), "listeners").state).toBe("optional");
    expect(isReady(setupSteps(snapshot()))).toBe(true);
  });

  it("says whether a printed QR will keep working", () => {
    const rotating = step(snapshot(), "listeners");
    const permanent = step(snapshot({ fixedRoomCode: "GRACE3" }), "listeners");
    expect(rotating.fix ?? "").toContain("cannot carry a code that changes");
    // Phones are always on (2026-12-11): the step reads as on either way.
    expect(rotating.value).toBe("On · new code each service");
    expect(permanent.value).toContain("GRACE3");
    expect(permanent.fix).toBeNull();
  });

  it("counts only the required steps in the progress summary", () => {
    expect(requiredProgress(setupSteps(snapshot()))).toEqual({ done: 4, total: 4 });
    expect(requiredProgress(setupSteps(snapshot({ inputHasSignal: false })))).toEqual({
      done: 3,
      total: 4,
    });
  });
});

// A step that needs a hand carries the control that satisfies it, so the
// volunteer is not sent to another screen to finish a soundcheck.
describe("setup steps that fix themselves in place", () => {
  it("offers the test tone on the untested output, and nothing once it has passed", () => {
    expect(step(snapshot({ outputTest: null }), "output").action).toBe("test-output");
    expect(step(snapshot({ outputTest: "fail" }), "output").action).toBe("test-output");
    expect(step(snapshot({ outputTest: "pass" }), "output").action).toBeUndefined();
  });

  it("offers the device refresh only when the browser has not been asked", () => {
    const blocked = step(snapshot({ devicesAvailable: false, inputHasSignal: false }), "input");
    expect(blocked.action).toBe("refresh-devices");
    // No signal on a visible device is cabling, not a permission: no button.
    expect(step(snapshot({ inputHasSignal: false }), "input").action).toBeUndefined();
  });

  it("shows what the meter measured on a passed input, and nothing on an unproven one", () => {
    expect(step(snapshot({ inputPeakDbfs: -21.6 }), "input").proof).toBe("heard at -22 dBFS");
    expect(step(snapshot({ inputHasSignal: false, inputPeakDbfs: -70 }), "input").proof).toBeUndefined();
    // A snapshot that carries no level makes no claim.
    expect(step(snapshot(), "input").proof).toBeUndefined();
  });
});

describe("the Live screen's key line", () => {
  it("names the organization's own key when one is selected", () => {
    expect(
      keyLine({ ownKeyName: "Desk", included: { seconds: 900, trialAvailable: false }, active: true }),
    ).toBe("KEY · Desk");
  });

  it("asks for a key, not for a plan, when billing is off and there is no time", () => {
    vi.stubEnv("VITE_BILLING_ENABLED", "");
    const none = step(snapshot({ hasOwnKey: false, included: { seconds: 0, trialAvailable: false } }), "credential");
    expect(none.value).toBe("No API key");
    expect(none.fix).not.toMatch(/plan|Event Pass/);
    vi.unstubAllEnvs();
  });

  /// The first thing an operator on the trial wants to know once they are
  /// live, and until 2026-11-11 only the Setup screen said it.
  it("says how much included time is left", () => {
    expect(
      keyLine({ ownKeyName: null, included: { seconds: 27 * 60, trialAvailable: false }, active: true }),
    ).toBe("KEY · Included time · 27 min left");
  });

  it("offers the trial before it has been taken", () => {
    expect(
      keyLine({ ownKeyName: null, included: { seconds: 0, trialAvailable: true }, active: false }),
    ).toBe("KEY · Included time · 30 min trial");
  });

  /// Paid up front: the last slice is still translating at a zero balance.
  it("reads zero, not 'no key', while the last slice is running", () => {
    expect(
      keyLine({ ownKeyName: null, included: { seconds: 0, trialAvailable: false }, active: true }),
    ).toBe("KEY · Included time · 0 min left");
  });

  it("falls back to the plain labels when the balance is not known", () => {
    expect(keyLine({ ownKeyName: null, included: null, active: true })).toBe("KEY · Included time");
    expect(keyLine({ ownKeyName: null, included: null, active: false })).toBe("KEY · No key");
  });
});

describe("INCLUDED_SLICE_MINUTES", () => {
  it("is the slice the server sells", async () => {
    const { readFileSync } = await import("node:fs");
    const server = readFileSync(new URL("../../../api/gemini-token.ts", import.meta.url), "utf8");
    expect(server).toContain(`const SLICE_SECONDS = ${INCLUDED_SLICE_MINUTES} * 60;`);
  });
});

describe("restartCost", () => {
  const left = (seconds: number) => restartCost({ seconds, trialAvailable: false }).word;
  it("is a whole slice when the balance covers one or is not known", () => {
    expect(restartCost(null).word).toBe("Use 10 min?");
    expect(left(600)).toBe("Use 10 min?");
    expect(left(90 * 60)).toBe("Use 10 min?");
  });
  it("is what is left when that is less than a slice, counted as the KEY line counts it", () => {
    for (const seconds of [599, 570, 540, 61, 60]) {
      const minutes = Number(formatIncluded(seconds).replace(" min", ""));
      expect(left(seconds)).toBe(`Use ${minutes} min?`);
    }
    expect(left(570)).toBe("Use 9 min?");
    expect(restartCost({ seconds: 119, trialAvailable: false }).detail).toBe(
      "This may use the last 1 minute of included time.",
    );
  });
  it("does not call under a minute nothing", () => {
    expect(left(59)).toBe("Use <1 min?");
    expect(left(1)).toBe("Use <1 min?");
  });
  it("asks about the stop when nothing is left", () => {
    expect(left(0)).toBe("Stop it?");
    expect(left(-5)).toBe("Stop it?");
    expect(restartCost({ seconds: 0, trialAvailable: false }).detail).toContain("will stop this language");
  });
  it("offers a retry on a stopped feed with nothing left, and only then", () => {
    expect(restartCost({ seconds: 0, trialAvailable: false }, true).word).toBe("Retry?");
    expect(restartCost({ seconds: 240, trialAvailable: false }, true).word).toBe("Use 4 min?");
    expect(restartCost(null, true).word).toBe("Use 10 min?");
  });

  it("counts a trial not yet granted as a slice, whatever the balance reads", () => {
    expect(restartCost({ seconds: 0, trialAvailable: true }).word).toBe("Use 10 min?");
  });
});
