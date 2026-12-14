import { describe, expect, it } from "vitest";
import {
  ALL_OUTPUTS,
  formatOutputSpec,
  outputChannelOptions,
  parseOutputSpec,
  planOutputRouting,
  toneTargetOptions,
  toneTargets,
} from "./outputChannels";

// The output spec: offer stereo pairs AND their individual mono channels —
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

describe("planOutputRouting", () => {
  const plan = (o: Partial<Parameters<typeof planOutputRouting>[0]> = {}) =>
    planOutputRouting({ slotOutputs: [], phonesWereSwitchedOn: false, ...o });

  it("keeps a lone whole-device feed off the router entirely", () => {
    // The <audio> element's own setSinkId is a better-supported way to reach
    // the interface than an AudioContext sink, so the router is for feeds that
    // actually need it — not the default path.
    expect(plan().usesRouter).toBe(false);
    expect(plan({ slotOutputs: ["device"] }).usesRouter).toBe(false);
  });

  it("routes as soon as a feed names a channel, or there is more than one", () => {
    expect(plan({ slotOutputs: ["m2"] }).usesRouter).toBe(true);
    expect(plan({ slotOutputs: ["device", "device"] }).usesRouter).toBe(true);
  });

  it("keeps a church that had switched phones on on the router it has played through", () => {
    // Phones are always on since 2026-12-11, and must not move either kind of
    // church to a different house path: one that never had phones on stays
    // off the router (above), one that did stays on it.
    expect(plan({ phonesWereSwitchedOn: true }).usesRouter).toBe(true);
    expect(plan({ slotOutputs: ["device"], phonesWereSwitchedOn: true }).usesRouter).toBe(true);
  });

  // The `multiFeed: false` case this used to assert is gone with the OpenAI
  // engine (2026-08-20) — it was the only caller that could pass false, because
  // it tapped its remote WebRTC stream and never reached the router. What is
  // left is the honest floor: one whole-device feed, no listeners, no router.
  it("stays off the router for a single whole-device feed with no listeners", () => {
    const p = plan({ slotOutputs: ["device"], phonesWereSwitchedOn: false });
    expect(p.usesRouter).toBe(false);
    expect(p.specs).toHaveLength(1);
  });

  it("reports whole-device as the assignment when no slot is configured", () => {
    // The specs drive whether the router widens the destination at all, so a
    // slot-less session must still say what it is doing.
    expect(plan({ phonesWereSwitchedOn: true }).specs).toEqual([{ mode: "device", base: 0 }]);
  });

  it("carries every enabled slot's assignment, in order", () => {
    expect(plan({ slotOutputs: ["m2", "s4"] }).specs).toEqual([
      { mode: "mono", base: 2 },
      { mode: "stereo", base: 4 },
    ]);
  });
});

// 2026-10: the test signal reached only the first output. It
// beeped specs[0] and nothing else, so feed 2's channel was never testable.
describe("test tone targets", () => {
  it("beeps every feed's output by default", () => {
    expect(toneTargets(["m0", "m2"], ALL_OUTPUTS)).toEqual(["m0", "m2"]);
  });

  it("beeps only the output the operator picked", () => {
    expect(toneTargets(["m0", "m2"], "m2")).toEqual(["m2"]);
  });

  it("beeps a shared output once", () => {
    expect(toneTargets(["s0", "s0"], ALL_OUTPUTS)).toEqual(["s0"]);
  });

  // The picked feed was switched off or moved: beeping nothing would let a
  // test pass about no output at all.
  it("falls back to every output when the choice no longer matches a feed", () => {
    expect(toneTargets(["m0", "m1"], "m5")).toEqual(["m0", "m1"]);
  });

  it("offers All plus each output, named by the languages on it", () => {
    expect(
      toneTargetOptions([
        { name: "Estonian", output: "m0" },
        { name: "Russian", output: "m2" },
      ]),
    ).toEqual([
      { value: ALL_OUTPUTS, label: "All outputs" },
      { value: "m0", label: "Estonian — ch 1 mono" },
      { value: "m2", label: "Russian — ch 3 mono" },
    ]);
  });

  it("offers no choice when every feed shares one output", () => {
    expect(
      toneTargetOptions([
        { name: "Estonian", output: "device" },
        { name: "Russian", output: "device" },
      ]),
    ).toEqual([]);
  });
});
