import { describe, expect, it } from "vitest";
import {
  captureConstraints,
  channelOptions,
  disambiguateLabels,
  isAliasDeviceId,
  isBareComputerMic,
  primeAndEnumerate,
  resolveDevice,
} from "./audioDevices";

const devices = [
  { deviceId: "usb-in", label: "USB Audio CODEC" },
  { deviceId: "built-in", label: "MacBook Pro Microphone" },
];

describe("resolveDevice", () => {
  it("keeps a saved device that is still present", () => {
    expect(resolveDevice("usb-in", devices)).toEqual({ deviceId: "usb-in", missing: false });
  });

  it("falls back to default and flags it when the saved device is gone", () => {
    expect(resolveDevice("unplugged", devices)).toEqual({ deviceId: null, missing: true });
  });

  it("uses the default without a warning when nothing was saved", () => {
    expect(resolveDevice(null, devices)).toEqual({ deviceId: null, missing: false });
  });
});

describe("captureConstraints", () => {
  it("always disables voice processing (line-level feed, not a mic)", () => {
    const audio = captureConstraints("usb-in").audio as MediaTrackConstraints;
    expect(audio.echoCancellation).toBe(false);
    expect(audio.noiseSuppression).toBe(false);
    expect(audio.autoGainControl).toBe(false);
    expect(audio.deviceId).toEqual({ exact: "usb-in" });
  });

  it("requests all channels only when more than one is needed", () => {
    expect((captureConstraints("d", 1).audio as MediaTrackConstraints).channelCount).toBeUndefined();
    expect((captureConstraints("d", 8).audio as MediaTrackConstraints).channelCount).toEqual({
      ideal: 8,
    });
  });

  it("enables echo cancellation only when explicitly asked", () => {
    const raw = captureConstraints("d", 1).audio as MediaTrackConstraints;
    const demo = captureConstraints("d", 1, true).audio as MediaTrackConstraints;
    expect(raw.echoCancellation).toBe(false);
    expect(demo.echoCancellation).toBe(true);
    // Only echo cancellation flips — suppression and AGC stay off even in a
    // demo, so the voice itself is never reshaped.
    expect(demo.noiseSuppression).toBe(false);
    expect(demo.autoGainControl).toBe(false);
  });
});

describe("isBareComputerMic", () => {
  it("recognizes computers' own microphones", () => {
    for (const label of [
      "MacBook Pro Microphone",
      "MacBook Air Microphone",
      "Built-in Microphone",
      "Internal Microphone",
      "Default - MacBook Pro Microphone",
      "Microphone Array (Realtek(R) Audio)",
      "iMac Microphone",
    ]) {
      expect(isBareComputerMic(label), label).toBe(true);
    }
  });

  it("leaves interfaces and board feeds on the raw path", () => {
    for (const label of [
      "USB Audio CODEC",
      "Scarlett 2i2 USB",
      "Dante Virtual Soundcard",
      "BlackHole 2ch",
      "Yamaha MG10XU",
      "External Microphone", // a plugged-in mic is not the laptop hearing itself
      "",
    ]) {
      expect(isBareComputerMic(label), label || "(empty)").toBe(false);
    }
  });
});

describe("channelOptions", () => {
  it("offers a default plus one entry per channel, 1-indexed for humans", () => {
    expect(channelOptions(2)).toEqual([
      { value: "", label: "All channels (default)" },
      { value: "0", label: "Channel 1" },
      { value: "1", label: "Channel 2" },
    ]);
  });

  it("is just the default for a single-channel device", () => {
    expect(channelOptions(1)).toEqual([
      { value: "", label: "All channels (default)" },
      { value: "0", label: "Channel 1" },
    ]);
  });
});

describe("Windows default-role aliases", () => {
  // The church's Dante interface appeared TWICE in the console's output picker
  // during the 2026-08-13 conference — once as itself, once as "Suhtlus -
  // Speakers (Dante USB I/O Module)", Windows' Communications role pointing at
  // it — while Windows' own list showed it once. With audio failing, the sound
  // team burned the service switching between the two looking for the real one.
  const enumerated = [
    { kind: "audiooutput", deviceId: "default", groupId: "g-realtek", label: "Vaikimisi - Speakers (Realtek(R) Audio)" },
    { kind: "audiooutput", deviceId: "communications", groupId: "g-dante", label: "Suhtlus - Speakers (Dante USB I/O Module)" },
    { kind: "audiooutput", deviceId: "dante-out", groupId: "g-dante", label: "Speakers (Dante USB I/O Module)" },
    { kind: "audiooutput", deviceId: "realtek-out", groupId: "g-realtek", label: "Speakers (Realtek(R) Audio)" },
    { kind: "audioinput", deviceId: "communications", groupId: "g-dante", label: "Suhtlus - Microphone (Dante USB I/O Module)" },
    { kind: "audioinput", deviceId: "dante-in", groupId: "g-dante", label: "Microphone (Dante USB I/O Module)" },
  ];

  const withFakeMediaDevices = async () => {
    const original = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
          enumerateDevices: async () => enumerated,
        },
      },
    });
    try {
      return await primeAndEnumerate();
    } finally {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: original });
    }
  };

  it("names the pseudo-devices Chromium invents for Windows' two default roles", () => {
    expect(isAliasDeviceId("default")).toBe(true);
    expect(isAliasDeviceId("communications")).toBe(true);
    expect(isAliasDeviceId("dante-out")).toBe(false);
  });

  it("offers only real hardware, so the picker matches the machine's own list", async () => {
    const list = await withFakeMediaDevices();
    expect(list.outputs.map((d) => d.deviceId)).toEqual(["dante-out", "realtek-out"]);
    expect(list.inputs.map((d) => d.deviceId)).toEqual(["dante-in"]);
  });

  it("maps each alias to the hardware it currently stands for, by group", async () => {
    // What makes an old saved selection recoverable rather than "unplugged" —
    // and note the two roles point at DIFFERENT hardware here, exactly the
    // church's situation: media default on the laptop speakers, communications
    // default on the Dante interface.
    const list = await withFakeMediaDevices();
    expect(list.aliases.outputs).toEqual({ default: "realtek-out", communications: "dante-out" });
    // Same id, other direction, different hardware — one flat map would let
    // the microphone answer for the speakers.
    expect(list.aliases.inputs).toEqual({ communications: "dante-in" });
  });
});

describe("disambiguateLabels", () => {
  // Two of the same interface — the church expects a second Dante USB module
  // on 2026-08-14 — report the same label, so the picker would show two
  // identical lines addressing different hardware.
  it("numbers duplicates so two identical modules can be told apart", () => {
    expect(
      disambiguateLabels([
        { deviceId: "a", label: "Speakers (Dante USB I/O Module)" },
        { deviceId: "b", label: "Speakers (Dante USB I/O Module)" },
        { deviceId: "c", label: "Speakers (Realtek(R) Audio)" },
      ]),
    ).toEqual([
      { deviceId: "a", label: "Speakers (Dante USB I/O Module) — #1" },
      { deviceId: "b", label: "Speakers (Dante USB I/O Module) — #2" },
      { deviceId: "c", label: "Speakers (Realtek(R) Audio)" },
    ]);
  });

  it("leaves a lone device's name alone", () => {
    // Numbering a single device would read as "there is another one".
    const one = [{ deviceId: "a", label: "Speakers (Dante USB I/O Module)" }];
    expect(disambiguateLabels(one)).toEqual(one);
  });

  it("does not renumber across different labels", () => {
    const devices = [
      { deviceId: "a", label: "Mic (X)" },
      { deviceId: "b", label: "Mic (Y)" },
    ];
    expect(disambiguateLabels(devices)).toEqual(devices);
  });
});
