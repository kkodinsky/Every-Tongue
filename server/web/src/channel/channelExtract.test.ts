import { describe, expect, it } from "vitest";
import { availableInputChannels, resolveExtractChannel } from "./channelExtract";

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

/// The source node's channelCount is the node's mixing width (2 by default),
/// not the device's. Read as the device's width it made channel 3 of an 8-in
/// interface "not on this device" and fell back to channel 1 — silently, from
/// the operator's point of view, since the session ran perfectly on the wrong
/// channel.
describe("availableInputChannels", () => {
  it("believes the track over the node", () => {
    expect(availableInputChannels(8, 8, 2)).toBe(8);
    expect(availableInputChannels(6, undefined, 2)).toBe(6);
  });

  it("falls back to the console's own probe when the track does not say", () => {
    expect(availableInputChannels(undefined, 8, 2)).toBe(8);
  });

  it("uses the node only as a last resort, never below one", () => {
    expect(availableInputChannels(undefined, undefined, 2)).toBe(2);
    expect(availableInputChannels(0, 0, 0)).toBe(1);
    expect(availableInputChannels(Number.NaN, -3, 1)).toBe(1);
  });
});
