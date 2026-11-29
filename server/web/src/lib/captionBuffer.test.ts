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
    expect(buffer.history).toEqual([]);
  });

  it("retains full session history even after lines trims for the console", () => {
    const buffer = new CaptionBuffer(2);
    buffer.applyDelta("One.");
    buffer.applyDelta("Two.");
    buffer.applyDelta("Three.");
    buffer.applyDelta("Four");
    expect(buffer.lines.map((l) => l.text)).toEqual(["Three.", "Four"]);
    expect(buffer.history.map((l) => l.text)).toEqual(["One.", "Two.", "Three.", "Four"]);
    expect(buffer.history.map((l) => l.isFinal)).toEqual([true, true, true, false]);
  });

  it("trims history only past maxHistory", () => {
    const buffer = new CaptionBuffer(2, 4);
    for (let i = 1; i <= 6; i++) {
      buffer.applyDelta(`Line ${i}.`);
    }
    expect(buffer.lines.map((l) => l.text)).toEqual(["Line 5.", "Line 6."]);
    expect(buffer.history.map((l) => l.text)).toEqual([
      "Line 3.",
      "Line 4.",
      "Line 5.",
      "Line 6.",
    ]);
  });

  it("finalizes sentences on CJK and Hindi sentence-final punctuation", () => {
    const buffer = new CaptionBuffer();
    buffer.applyDelta("起初神创造天地。");
    buffer.applyDelta("こんにちは！");
    buffer.applyDelta("नमस्ते।");
    expect(buffer.lines.map((l) => [l.text, l.isFinal])).toEqual([
      ["起初神创造天地。", true],
      ["こんにちは！", true],
      ["नमस्ते।", true],
    ]);
  });

  it("gives each buffer instance a distinct sessionId and rotates it on reset", () => {
    const a = new CaptionBuffer();
    const b = new CaptionBuffer();
    expect(a.sessionId).not.toBe(b.sessionId);
    const before = a.sessionId;
    a.reset();
    expect(a.sessionId).not.toBe(before);
  });
});

/// A reconnect closes the open line so the replacement socket's first words
/// start a fresh one — instead of being glued to a sentence the old socket never
/// finished, or the pane being wiped as if the service had restarted.
it("closes the open line without dropping it", () => {
  const buffer = new CaptionBuffer();
  buffer.applyDelta("For God so loved");
  buffer.closeLine();
  buffer.applyDelta(" the world.");
  expect(buffer.lines.map((l) => [l.text, l.isFinal])).toEqual([
    ["For God so loved", true],
    [" the world.", true],
  ]);
});

it("closeLine on an empty buffer is a no-op", () => {
  const buffer = new CaptionBuffer();
  buffer.closeLine();
  expect(buffer.lines).toEqual([]);
});
