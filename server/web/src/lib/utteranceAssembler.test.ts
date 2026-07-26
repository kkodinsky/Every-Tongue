import { describe, expect, it } from "vitest";
import { UtteranceAssembler } from "./utteranceAssembler";

const bytes = (...values: number[]) => new Uint8Array(values);

/// A minimal but structurally real WAV: "RIFF" <size> "WAVE" + payload. The
/// assembler splits on this header, so tests must use the genuine shape.
const wav = (...payload: number[]) => {
  const out = new Uint8Array(12 + payload.length);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  new DataView(out.buffer).setUint32(4, 4 + payload.length, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  out.set(payload, 12);
  return out;
};
const read = (buffer: ArrayBuffer | null) => Array.from(new Uint8Array(buffer!));

describe("UtteranceAssembler", () => {
  it("joins pushed chunks in order", () => {
    const a = new UtteranceAssembler();
    a.push(wav(1, 2));
    a.push(bytes(3));
    expect(read(a.complete())).toEqual([...wav(1, 2), 3]);
  });

  it("returns null when completing with nothing buffered", () => {
    expect(new UtteranceAssembler().complete()).toBeNull();
  });

  it("resets after complete so the next utterance starts clean", () => {
    const a = new UtteranceAssembler();
    a.push(wav(9));
    expect(a.complete()).not.toBeNull();
    // Critical: a second complete must NOT replay the previous utterance —
    // that stale-buffer behavior is what made audio lag one line behind.
    expect(a.complete()).toBeNull();
    a.push(wav(7));
    expect(read(a.complete())).toEqual([...wav(7)]);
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

  // Verified against a live Azure session (ru-RU → en, continuous): three
  // spoken sentences produced three separate RIFF WAVs on `synthesizing`, and
  // SynthesizingAudioCompleted fired ONCE at the end of the turn — not per
  // utterance. Concatenating until that event yields one blob whose header
  // still declares only the first utterance's length, so decoders play (at
  // most) sentence one, minutes late. Each new RIFF header IS the boundary.
  it("emits the previous utterance when a new WAV header arrives", () => {
    const a = new UtteranceAssembler();
    expect(a.push(wav(1, 2))).toBeNull(); // first utterance, nothing to flush yet
    expect(read(a.push(wav(3)))).toEqual([...wav(1, 2)]);
    expect(read(a.push(wav(4)))).toEqual([...wav(3)]);
    expect(read(a.complete())).toEqual([...wav(4)]); // turn end flushes the last
  });

  it("keeps a split utterance whole — only a real header starts a new one", () => {
    const a = new UtteranceAssembler();
    a.push(wav(1));
    // Continuation chunks are raw PCM with no header; they belong to the
    // utterance in progress, however they happen to be split by the socket.
    expect(a.push(bytes(2, 3))).toBeNull();
    expect(a.push(bytes(4))).toBeNull();
    expect(read(a.push(wav(9)))).toEqual([...wav(1), 2, 3, 4]);
  });

  it("does not split on PCM that merely begins with the bytes of 'RIFF'", () => {
    const a = new UtteranceAssembler();
    a.push(wav(1));
    // "RIFF" without "WAVE" at offset 8 is sample data, not a header.
    const decoy = new Uint8Array(12);
    decoy.set([0x52, 0x49, 0x46, 0x46], 0);
    expect(a.push(decoy)).toBeNull();
    expect(read(a.complete())).toEqual([...wav(1), ...decoy]);
  });

  it("drops a headerless fragment when joining mid-utterance", () => {
    const a = new UtteranceAssembler();
    // e.g. Hold released partway through a sentence: these bytes have no WAV
    // header and would decode to nothing, so they must never be emitted.
    expect(a.push(bytes(1, 2, 3))).toBeNull();
    expect(a.complete()).toBeNull();
    // The next real utterance is picked up cleanly.
    a.push(wav(5));
    expect(read(a.complete())).toEqual([...wav(5)]);
  });

  it("reports whether anything is buffered", () => {
    const a = new UtteranceAssembler();
    expect(a.isEmpty).toBe(true);
    a.push(wav(1));
    expect(a.isEmpty).toBe(false);
    a.complete();
    expect(a.isEmpty).toBe(true);
  });
});
