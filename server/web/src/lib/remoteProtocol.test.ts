import { describe, expect, it } from "vitest";
import {
  describeCommand,
  parseCommand,
  parseConsoleMessage,
  parseRemoteMessage,
  REMOTE_PROTOCOL_VERSION,
} from "./remoteProtocol";

const NONCE = "a".repeat(32);
const PROOF = "b".repeat(64);

describe("parseCommand", () => {
  it("accepts every command the surface can send", () => {
    expect(parseCommand({ do: "arm" })).toEqual({ do: "arm" });
    expect(parseCommand({ do: "end" })).toEqual({ do: "end" });
    expect(parseCommand({ do: "hold", on: true })).toEqual({ do: "hold", on: true });
    expect(parseCommand({ do: "volume", v: 0.5 })).toEqual({ do: "volume", v: 0.5 });
    expect(parseCommand({ do: "gate", db: -40 })).toEqual({ do: "gate", db: -40 });
    expect(parseCommand({ do: "listeners", on: false })).toEqual({ do: "listeners", on: false });
    expect(parseCommand({ do: "startFeed", lang: "ko" })).toEqual({ do: "startFeed", lang: "ko" });
  });

  it("treats gate null as the gate being off, not as a missing field", () => {
    expect(parseCommand({ do: "gate", db: null })).toEqual({ do: "gate", db: null });
    expect(parseCommand({ do: "gate" })).toBeNull();
  });

  it("refuses a hold that does not say which way", () => {
    // An intent with no direction is the toggle this protocol exists to avoid.
    expect(parseCommand({ do: "hold" })).toBeNull();
    expect(parseCommand({ do: "hold", on: "yes" })).toBeNull();
  });

  it("refuses NaN and Infinity where a number is expected", () => {
    // The reason `bounded` exists: NaN through a comparison written the other
    // way round reaches a gain node and silences a feed with no error at all.
    expect(parseCommand({ do: "volume", v: Number.NaN })).toBeNull();
    expect(parseCommand({ do: "volume", v: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseCommand({ do: "gate", db: Number.NaN })).toBeNull();
  });

  it("bounds the values it accepts", () => {
    expect(parseCommand({ do: "volume", v: 1.5 })).toBeNull();
    expect(parseCommand({ do: "volume", v: -0.1 })).toBeNull();
    expect(parseCommand({ do: "gate", db: -200 })).toBeNull();
    expect(parseCommand({ do: "gate", db: 0 })).toBeNull();
  });

  it("refuses a language tag that is not one", () => {
    expect(parseCommand({ do: "startFeed", lang: "" })).toBeNull();
    expect(parseCommand({ do: "startFeed", lang: "not a language" })).toBeNull();
    expect(parseCommand({ do: "startFeed", lang: "../../etc" })).toBeNull();
  });

  it("refuses anything that is not a command", () => {
    expect(parseCommand(null)).toBeNull();
    expect(parseCommand([])).toBeNull();
    expect(parseCommand("arm")).toBeNull();
    expect(parseCommand({ do: "reboot" })).toBeNull();
  });
});

describe("parseCommand: setup", () => {
  it("accepts the setup intents", () => {
    expect(parseCommand({ do: "inputDevice", id: "abc" })).toEqual({ do: "inputDevice", id: "abc" });
    expect(parseCommand({ do: "outputDevice", id: null })).toEqual({ do: "outputDevice", id: null });
    expect(parseCommand({ do: "inputChannel", ch: 1 })).toEqual({ do: "inputChannel", ch: 1 });
    expect(parseCommand({ do: "inputChannel", ch: null })).toEqual({ do: "inputChannel", ch: null });
    expect(parseCommand({ do: "feed", slot: 1, enabled: true, lang: "ko", output: "m2" })).toEqual({
      do: "feed",
      slot: 1,
      enabled: true,
      lang: "ko",
      output: "m2",
    });
    expect(parseCommand({ do: "refreshDevices" })).toEqual({ do: "refreshDevices" });
  });

  it("refuses malformed setup", () => {
    expect(parseCommand({ do: "inputDevice" })).toBeNull();
    expect(parseCommand({ do: "inputDevice", id: "" })).toBeNull();
    expect(parseCommand({ do: "inputDevice", id: "x".repeat(513) })).toBeNull();
    expect(parseCommand({ do: "inputChannel", ch: 1.5 })).toBeNull();
    expect(parseCommand({ do: "feed", slot: 64, lang: "ko" })).toBeNull();
    expect(parseCommand({ do: "feed", slot: 0 })).toBeNull();
    expect(parseCommand({ do: "feed", slot: 0, output: "x1" })).toBeNull();
    expect(parseCommand({ do: "feed", slot: 0, enabled: "yes" })).toBeNull();
    expect(parseCommand({ do: "feed", slot: 0, output: "m1", cur: 3 })).toBeNull();
  });
});

describe("parseRemoteMessage", () => {
  it("reads an auth message off the wire", () => {
    expect(parseRemoteMessage(JSON.stringify({ t: "auth", nonce: NONCE, proof: PROOF }))).toEqual({
      t: "auth",
      nonce: NONCE,
      proof: PROOF,
    });
  });

  it("refuses a nonce or proof that is not hex of a plausible length", () => {
    expect(parseRemoteMessage({ t: "auth", nonce: "zz", proof: PROOF })).toBeNull();
    expect(parseRemoteMessage({ t: "auth", nonce: NONCE, proof: "not-hex" })).toBeNull();
    expect(parseRemoteMessage({ t: "auth", nonce: NONCE, proof: "A".repeat(64) })).toBeNull();
  });

  it("reads a command with its id", () => {
    expect(parseRemoteMessage({ t: "cmd", id: 7, cmd: { do: "arm" } })).toEqual({
      t: "cmd",
      id: 7,
      cmd: { do: "arm" },
    });
  });

  it("refuses a command with a bad id or a bad body", () => {
    expect(parseRemoteMessage({ t: "cmd", id: -1, cmd: { do: "arm" } })).toBeNull();
    expect(parseRemoteMessage({ t: "cmd", id: 1.5, cmd: { do: "arm" } })).toBeNull();
    expect(parseRemoteMessage({ t: "cmd", cmd: { do: "arm" } })).toBeNull();
    expect(parseRemoteMessage({ t: "cmd", id: 1, cmd: { do: "nope" } })).toBeNull();
  });

  it("survives malformed JSON without throwing", () => {
    expect(parseRemoteMessage("{not json")).toBeNull();
    expect(parseRemoteMessage(undefined)).toBeNull();
  });
});

describe("parseConsoleMessage", () => {
  it("reads the challenge", () => {
    expect(
      parseConsoleMessage({ t: "hello", v: REMOTE_PROTOCOL_VERSION, nonce: NONCE }),
    ).toEqual({ t: "hello", v: REMOTE_PROTOCOL_VERSION, nonce: NONCE });
  });

  it("carries a version it does not know, so the remote can say so", () => {
    // Refusing an unknown version HERE would leave the remote unable to tell
    // "the console is ahead of me" from "that was not a console".
    expect(parseConsoleMessage({ t: "hello", v: 99, nonce: NONCE })).toMatchObject({ v: 99 });
  });

  it("reads a welcome and names the console", () => {
    expect(parseConsoleMessage({ t: "welcome", proof: PROOF, console: "St Peter's" })).toEqual({
      t: "welcome",
      proof: PROOF,
      console: "St Peter's",
    });
  });

  it("never leaves the console unnamed", () => {
    expect(parseConsoleMessage({ t: "welcome", proof: PROOF })).toMatchObject({
      console: "Console",
    });
  });

  it("refuses a welcome with no usable proof", () => {
    expect(parseConsoleMessage({ t: "welcome" })).toBeNull();
    expect(parseConsoleMessage({ t: "welcome", proof: "short" })).toBeNull();
  });

  it("reads a refusal, with a fallback reason", () => {
    expect(parseConsoleMessage({ t: "denied", why: "rotated" })).toEqual({
      t: "denied",
      why: "rotated",
    });
    expect(parseConsoleMessage({ t: "denied" })).toMatchObject({ why: "refused" });
  });

  it("reads an ack, treating anything but true as not ok", () => {
    expect(parseConsoleMessage({ t: "ack", id: 3, ok: true })).toEqual({ t: "ack", id: 3, ok: true });
    expect(parseConsoleMessage({ t: "ack", id: 3, ok: "yes", why: "no" })).toEqual({
      t: "ack",
      id: 3,
      ok: false,
      why: "no",
    });
  });

  it("bounds the level, which drives a canvas width", () => {
    expect(parseConsoleMessage({ t: "lvl", db: -23.4 })).toEqual({ t: "lvl", db: -23.4 });
    expect(parseConsoleMessage({ t: "lvl", db: Number.NaN })).toBeNull();
    expect(parseConsoleMessage({ t: "lvl", db: -1e9 })).toBeNull();
  });

  it("accepts a snapshot with the fields the surface renders from", () => {
    const snapshot = {
      t: "snap",
      atMs: 1,
      transport: { kind: "live", live: true, elapsedMs: 0, error: null, holding: false },
      input: {},
      output: {},
      feeds: [],
      listeners: {},
    };
    expect(parseConsoleMessage(snapshot)).toMatchObject({ t: "snap" });
  });

  it("refuses a snapshot missing a section the surface reads unconditionally", () => {
    expect(parseConsoleMessage({ t: "snap", atMs: 1, transport: {} })).toBeNull();
    expect(
      parseConsoleMessage({
        t: "snap",
        transport: {},
        input: {},
        output: {},
        feeds: {},
        listeners: {},
      }),
    ).toBeNull();
  });

  it("refuses a message type it has never heard of", () => {
    expect(parseConsoleMessage({ t: "reboot" })).toBeNull();
    expect(parseConsoleMessage("{bad")).toBeNull();
  });
});

describe("describeCommand", () => {
  it("words every command as the operator's own log line", () => {
    // The booth must never wonder why the session ended, so each of these ends
    // up in the console's log verbatim.
    expect(describeCommand({ do: "arm" })).toBe("go live");
    expect(describeCommand({ do: "end" })).toBe("end session");
    expect(describeCommand({ do: "hold", on: true })).toBe("hold");
    expect(describeCommand({ do: "hold", on: false })).toBe("resume");
    expect(describeCommand({ do: "volume", v: 0.55 })).toBe("volume \u221218 dB");
    expect(describeCommand({ do: "volume", v: 0 })).toBe("volume muted");
    expect(describeCommand({ do: "volume", v: 1 })).toBe("volume 0 dB");
    expect(describeCommand({ do: "gate", db: null })).toBe("gate off");
    expect(describeCommand({ do: "gate", db: -42 })).toBe("gate -42 dBFS");
    expect(describeCommand({ do: "listeners", on: true })).toBe("open the listener room");
    expect(describeCommand({ do: "startFeed", lang: "ko" })).toBe("start ko");
  });
});
