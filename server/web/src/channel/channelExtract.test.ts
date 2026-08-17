import { describe, expect, it } from "vitest";
import { resolveExtractChannel } from "./channelExtract";

describe("resolveExtractChannel", () => {
  it("taps the requested channel when the device has it", () => {
    expect(resolveExtractChannel(2, 8)).toEqual({ index: 2, fallbackFrom: null });
  });

  it("taps the last channel of an interface that exactly fits", () => {
    expect(resolveExtractChannel(1, 2)).toEqual({ index: 1, fallbackFrom: null });
  });

  it("falls back to channel 1 when the saved channel is past the end", () => {
    // The church's synced inputChannel meeting a volunteer's mono laptop mic:
    // this used to build a silent second channel and translate nothing.
    expect(resolveExtractChannel(1, 1)).toEqual({ index: 0, fallbackFrom: 1 });
  });

  it("reports which channel was asked for, not the one it settled on", () => {
    expect(resolveExtractChannel(7, 2)).toEqual({ index: 0, fallbackFrom: 7 });
  });

  it("falls back on a nonsense index rather than tapping nothing", () => {
    expect(resolveExtractChannel(-1, 2)).toEqual({ index: 0, fallbackFrom: -1 });
  });
});
