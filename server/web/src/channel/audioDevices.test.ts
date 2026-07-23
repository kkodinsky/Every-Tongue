import { describe, expect, it } from "vitest";
import { captureConstraints, channelOptions, resolveDevice } from "./audioDevices";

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
