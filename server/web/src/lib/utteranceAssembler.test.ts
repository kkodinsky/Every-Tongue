import { describe, expect, it } from "vitest";
import { UtteranceAssembler } from "./utteranceAssembler";

const bytes = (...values: number[]) => new Uint8Array(values);

describe("UtteranceAssembler", () => {
  it("joins pushed chunks in order", () => {
    const a = new UtteranceAssembler();
    a.push(bytes(1, 2));
    a.push(bytes(3));
    expect(Array.from(new Uint8Array(a.complete()!))).toEqual([1, 2, 3]);
  });

  it("returns null when completing with nothing buffered", () => {
    expect(new UtteranceAssembler().complete()).toBeNull();
  });

  it("resets after complete so the next utterance starts clean", () => {
    const a = new UtteranceAssembler();
    a.push(bytes(9));
    expect(a.complete()).not.toBeNull();
    // Critical: a second complete must NOT replay the previous utterance —
    // that stale-buffer behavior is what made audio lag one line behind.
    expect(a.complete()).toBeNull();
    a.push(bytes(7));
    expect(Array.from(new Uint8Array(a.complete()!))).toEqual([7]);
  });

  it("ignores empty chunks", () => {
    const a = new UtteranceAssembler();
    a.push(bytes());
    expect(a.complete()).toBeNull();
  });

  it("discard drops the buffer without emitting", () => {
    const a = new UtteranceAssembler();
    a.push(bytes(1));
    a.discard();
    expect(a.complete()).toBeNull();
  });

  it("reports whether anything is buffered", () => {
    const a = new UtteranceAssembler();
    expect(a.isEmpty).toBe(true);
    a.push(bytes(1));
    expect(a.isEmpty).toBe(false);
    a.complete();
    expect(a.isEmpty).toBe(true);
  });
});
