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
  engine: "openai",
  hasOwnKey: false,
  hasToken: true,
  languages: ["Russian"],
  devicesAvailable: true,
  inputDeviceLabel: "Dante Virtual Soundcard",
  outputDeviceLabel: "Dante Virtual Soundcard",
  inputHasSignal: true,
  outputTest: "pass",
  listenersEnabled: false,
  fixedRoomCode: null,
  ...overrides,
});

const step = (s: SetupSnapshot, id: string) => setupSteps(s).find((x) => x.id === id)!;

describe("credentials", () => {
  it("prefers the church's own key over the shared passphrase", () => {
    expect(credentialFor({ engine: "openai", hasOwnKey: true, hasToken: true })).toBe("own-key");
  });

  // The whole point of the bring-your-own-billing path: a church with its own
  // OpenAI account must not need a passphrase that only unlocks ours.
  it("lets a church operate on its own key with no passphrase at all", () => {
    expect(canOperate({ engine: "openai", hasOwnKey: true, hasToken: false })).toBe(true);
    expect(canOperate({ engine: "gemini", hasOwnKey: true, hasToken: false })).toBe(true);
  });

  // Azure's key lives on the server and is exchanged for a short-lived token,
  // so there is no key to bring.
  it("ignores an own key on Azure, where there is no bring-your-own path", () => {
    expect(canOperate({ engine: "azure", hasOwnKey: true, hasToken: false })).toBe(false);
    expect(credentialFor({ engine: "azure", hasOwnKey: true, hasToken: true })).toBe(
      "shared-token",
    );
  });

  it("cannot operate with neither", () => {
    expect(canOperate({ engine: "openai", hasOwnKey: false, hasToken: false })).toBe(false);
  });
});

describe("setup steps", () => {
  it("is ready when every required step is satisfied", () => {
    expect(isReady(setupSteps(snapshot()))).toBe(true);
  });

  it("names the account a session bills to", () => {
    expect(step(snapshot({ hasOwnKey: true }), "credential").value).toContain("own API key");
    expect(step(snapshot(), "credential").value).toContain("Built-in key");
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
