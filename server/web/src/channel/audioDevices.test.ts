import { describe, expect, it } from "vitest";
import {
  captureConstraints,
  channelOptions,
  isBareComputerMic,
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
