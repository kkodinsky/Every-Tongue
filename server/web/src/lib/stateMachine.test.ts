import { describe, expect, it } from "vitest";
import { backoffDelayS, MAX_ATTEMPTS, TranslationStateMachine } from "./stateMachine";

// Mirrors Tests/TranslationStateTests.swift.
describe("TranslationStateMachine", () => {
  const liveMachine = () => {
    const machine = new TranslationStateMachine();
    machine.apply({ kind: "startRequested" });
    machine.apply({ kind: "secretReceived" });
    machine.apply({ kind: "connected" });
    return machine;
  };

  it("follows the happy path to live", () => {
    const machine = new TranslationStateMachine();
    expect(machine.apply({ kind: "startRequested" })).toEqual({ kind: "fetchingSecret" });
    expect(machine.apply({ kind: "secretReceived" })).toEqual({ kind: "connecting" });
    expect(machine.apply({ kind: "connected" })).toEqual({ kind: "live" });
  });

  it("toggles hold between live and holding", () => {
    const machine = liveMachine();
    expect(machine.apply({ kind: "holdToggled" })).toEqual({ kind: "holding" });
    expect(machine.apply({ kind: "holdToggled" })).toEqual({ kind: "live" });
  });

  it("rejects hold while idle", () => {
    const machine = new TranslationStateMachine();
    expect(machine.apply({ kind: "holdToggled" })).toBeNull();
    expect(machine.state).toEqual({ kind: "idle" });
  });

  it("enters reconnecting on connection loss and can recover", () => {
    const machine = liveMachine();
    expect(machine.apply({ kind: "connectionLost" })).toEqual({ kind: "reconnecting", attempt: 1 });
    expect(machine.apply({ kind: "retryScheduled", attempt: 2 })).toEqual({
      kind: "reconnecting",
      attempt: 2,
    });
    expect(machine.apply({ kind: "connected" })).toEqual({ kind: "live" });
  });

  it("also reconnects on loss while holding", () => {
    const machine = liveMachine();
    machine.apply({ kind: "holdToggled" });
    expect(machine.apply({ kind: "connectionLost" })).toEqual({ kind: "reconnecting", attempt: 1 });
  });

  it("fails on give-up", () => {
    const machine = liveMachine();
    machine.apply({ kind: "connectionLost" });
    expect(machine.apply({ kind: "gaveUp", message: "no luck" })).toEqual({
      kind: "failed",
      message: "no luck",
    });
  });

  it("returns to idle on stop from anywhere", () => {
    const machine = liveMachine();
    expect(machine.apply({ kind: "stopRequested" })).toEqual({ kind: "idle" });
  });

  it("can restart after failure", () => {
    const machine = new TranslationStateMachine();
    machine.apply({ kind: "startRequested" });
    machine.apply({ kind: "gaveUp", message: "server down" });
    expect(machine.apply({ kind: "startRequested" })).toEqual({ kind: "fetchingSecret" });
  });

  it("ignores secretReceived while reconnecting", () => {
    const machine = liveMachine();
    machine.apply({ kind: "connectionLost" });
    expect(machine.apply({ kind: "secretReceived" })).toBeNull();
    expect(machine.state).toEqual({ kind: "reconnecting", attempt: 1 });
  });

  it("rejects non-sequential retry attempts", () => {
    const machine = liveMachine();
    machine.apply({ kind: "connectionLost" });
    expect(machine.apply({ kind: "retryScheduled", attempt: 3 })).toBeNull();
  });
});

describe("backoffDelayS", () => {
  it("is a bounded exponential: 1, 2, 4, 8, 16, then exhausted", () => {
    expect(backoffDelayS(1)).toBe(1);
    expect(backoffDelayS(2)).toBe(2);
    expect(backoffDelayS(3)).toBe(4);
    expect(backoffDelayS(4)).toBe(8);
    expect(backoffDelayS(5)).toBe(16);
    expect(backoffDelayS(6)).toBeNull();
    expect(backoffDelayS(0)).toBeNull();
    expect(MAX_ATTEMPTS).toBe(5);
  });
});
