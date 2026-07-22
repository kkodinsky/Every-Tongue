import { describe, expect, it } from "vitest";
import { CaptionBuffer } from "./captionBuffer";

// Mirrors Tests/CaptionBufferTests.swift.
describe("CaptionBuffer", () => {
  it("accumulates deltas into one open line", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("Hello ");
    buffer.applyDelta("world");
    expect(buffer.lines.map((l) => l.text)).toEqual(["Hello world"]);
    expect(buffer.lines.map((l) => l.isFinal)).toEqual([false]);
  });

  it("finalizes on sentence end; the next delta opens a new line", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("Hello world.");
    buffer.applyDelta(" Peace be");
    expect(buffer.lines.map((l) => l.text)).toEqual(["Hello world.", " Peace be"]);
    expect(buffer.lines.map((l) => l.isFinal)).toEqual([true, false]);
  });

  it("still finalizes with trailing whitespace", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("Amen! ");
    expect(buffer.lines.map((l) => l.isFinal)).toEqual([true]);
  });

  it("finalizes on a question mark", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("Who is like our God?");
    expect(buffer.lines.map((l) => l.isFinal)).toEqual([true]);
  });

  it("trims the oldest lines beyond max", () => {
    const buffer = new CaptionBuffer(2);
    buffer.applyDelta("One.");
    buffer.applyDelta("Two.");
    buffer.applyDelta("Three.");
    expect(buffer.lines.map((l) => l.text)).toEqual(["Two.", "Three."]);
  });

  it("keeps line ids unique across trimming", () => {
    const buffer = new CaptionBuffer(2);
    buffer.applyDelta("One.");
    buffer.applyDelta("Two.");
    buffer.applyDelta("Three.");
    expect(new Set(buffer.lines.map((l) => l.id)).size).toBe(buffer.lines.length);
  });

  it("reset clears everything", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("text");
    buffer.reset();
    expect(buffer.lines).toEqual([]);
  });
});
