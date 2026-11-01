import { describe, expect, it } from "vitest";
import {
  canOperate,
  credentialFor,
  isReady,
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
  listenersEnabled: false,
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
    expect(isReady(setupSteps(snapshot({ listenersEnabled: false })))).toBe(true);
  });

  it("says whether a printed QR will keep working", () => {
    const rotating = step(snapshot({ listenersEnabled: true }), "listeners").fix ?? "";
    const permanent = step(
      snapshot({ listenersEnabled: true, fixedRoomCode: "GRACE3" }),
      "listeners",
    ).value;
    expect(rotating).toContain("cannot carry a code that changes");
    expect(permanent).toContain("GRACE3");
  });

  it("counts only the required steps in the progress summary", () => {
    expect(requiredProgress(setupSteps(snapshot()))).toEqual({ done: 4, total: 4 });
    expect(requiredProgress(setupSteps(snapshot({ inputHasSignal: false })))).toEqual({
      done: 3,
      total: 4,
    });
  });
});
