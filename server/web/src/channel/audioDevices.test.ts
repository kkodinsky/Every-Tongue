import { describe, expect, it } from "vitest";
import { resolveDevice } from "./audioDevices";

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
