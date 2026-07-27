import { describe, expect, it } from "vitest";
import { formatOutputSpec, outputChannelOptions, parseOutputSpec } from "./outputChannels";

// the operator's spec: offer stereo pairs AND their individual mono channels —
// "1-2" plus sub-options "1", "2"; then "3-4" plus "3", "4".
describe("outputChannelOptions", () => {
  it("offers whole-device plus a pair and its mono channels for a 2-ch device", () => {
    expect(outputChannelOptions(2)).toEqual([
      { value: "device", label: "Whole device (default)" },
      { value: "s0", label: "Channels 1-2 (stereo)" },
      { value: "m0", label: "Channel 1 (mono)" },
      { value: "m1", label: "Channel 2 (mono)" },
    ]);
  });

  it("groups pairs in order for a 4-ch device", () => {
    expect(outputChannelOptions(4).map((o) => o.value)).toEqual([
      "device",
      "s0",
      "m0",
      "m1",
      "s2",
      "m2",
      "m3",
    ]);
    expect(outputChannelOptions(4).map((o) => o.label)).toContain("Channels 3-4 (stereo)");
    expect(outputChannelOptions(4).map((o) => o.label)).toContain("Channel 4 (mono)");
  });

  it("still offers the lone mono channel on a 1-ch device (no pair)", () => {
    expect(outputChannelOptions(1)).toEqual([
      { value: "device", label: "Whole device (default)" },
      { value: "m0", label: "Channel 1 (mono)" },
    ]);
  });

  it("handles an odd channel count by trailing a lone mono", () => {
    const values = outputChannelOptions(3).map((o) => o.value);
    expect(values).toEqual(["device", "s0", "m0", "m1", "m2"]);
  });

  it("degrades to whole-device only when the count is unusable", () => {
    expect(outputChannelOptions(0)).toEqual([{ value: "device", label: "Whole device (default)" }]);
  });
});

describe("parseOutputSpec", () => {
  it("parses the whole-device sentinel", () => {
    expect(parseOutputSpec("device")).toEqual({ mode: "device", base: 0 });
  });

  it("parses a mono channel index", () => {
    expect(parseOutputSpec("m0")).toEqual({ mode: "mono", base: 0 });
    expect(parseOutputSpec("m3")).toEqual({ mode: "mono", base: 3 });
  });

  it("parses a stereo pair base index", () => {
    expect(parseOutputSpec("s2")).toEqual({ mode: "stereo", base: 2 });
  });

  it("falls back to whole-device on anything unrecognized", () => {
    expect(parseOutputSpec("")).toEqual({ mode: "device", base: 0 });
    expect(parseOutputSpec("nonsense")).toEqual({ mode: "device", base: 0 });
    expect(parseOutputSpec("m-1")).toEqual({ mode: "device", base: 0 });
  });
});

describe("formatOutputSpec", () => {
  it("names the whole-device case", () => {
    expect(formatOutputSpec("device")).toBe("whole device");
  });

  it("names a mono channel 1-based for the operator", () => {
    expect(formatOutputSpec("m0")).toBe("ch 1 mono");
    expect(formatOutputSpec("m4")).toBe("ch 5 mono");
  });

  it("names a stereo pair by both its channels", () => {
    expect(formatOutputSpec("s0")).toBe("ch 1-2 st");
    expect(formatOutputSpec("s2")).toBe("ch 3-4 st");
  });

  it("falls back to whole device for junk", () => {
    expect(formatOutputSpec("nonsense")).toBe("whole device");
  });
});
