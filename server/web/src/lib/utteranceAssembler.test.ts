import { describe, expect, it } from "vitest";
import { UtteranceAssembler } from "./utteranceAssembler";

const bytes = (...values: number[]) => new Uint8Array(values);

/// A minimal but structurally real WAV: "RIFF" <size> "WAVE" + payload. The
/// assembler splits on this header AND trusts its declared length, so tests
/// must use the genuine shape. Padded to the 44-byte minimum a real header
/// occupies. `declared` overrides the size field to model a streaming writer.
const wav = (payload: number[], declared?: number) => {
  const body = [...payload, ...new Array(Math.max(0, 44 - 12 - payload.length)).fill(0)];
  const out = new Uint8Array(12 + body.length);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  new DataView(out.buffer).setUint32(4, declared ?? 4 + body.length, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  out.set(body, 12);
  return out;
};
/// A WAV whose header promises more bytes than it carries, so the rest has to
/// stream in — the shape that exercises multi-chunk assembly.
const wavExpecting = (total: number, payload: number[]) => wav(payload, total - 8);
const read = (buffer: ArrayBuffer | null) => Array.from(new Uint8Array(buffer!));
const readAll = (buffers: ArrayBuffer[]) => buffers.map((b) => Array.from(new Uint8Array(b)));

describe("UtteranceAssembler", () => {
  it("joins pushed chunks in order", () => {
    const a = new UtteranceAssembler();
    const head = wavExpecting(46, [1, 2]);
    expect(a.push(head)).toEqual([]);
    expect(readAll(a.push(bytes(3, 4)))).toEqual([[...head, 3, 4]]);
  });

  it("returns null when completing with nothing buffered", () => {
    expect(new UtteranceAssembler().complete()).toBeNull();
  });

  it("resets after complete so the next utterance starts clean", () => {
    const a = new UtteranceAssembler();
    a.push(wavExpecting(100, [9]));
    expect(a.complete()).not.toBeNull();
    // Critical: a second complete must NOT replay the previous utterance —
    // that stale-buffer behavior is what made audio lag one line behind.
    expect(a.complete()).toBeNull();
    a.push(wavExpecting(100, [7]));
    expect(read(a.complete())).toEqual([...wavExpecting(100, [7])]);
  });

  it("ignores empty chunks", () => {
    const a = new UtteranceAssembler();
    expect(a.push(bytes())).toEqual([]);
    expect(a.complete()).toBeNull();
  });

  it("discard drops the buffer without emitting", () => {
    const a = new UtteranceAssembler();
    a.push(wavExpecting(100, [1]));
    a.discard();
    expect(a.complete()).toBeNull();
  });

  // THE latency fix. Waiting for the next utterance's header means the last
  // thing said before any pause sits silent until the speaker resumes — which
  // is most of what made Azure feel slower than OpenAI. Azure states the exact
  // byte length in the header (verified live: data=78000, present 78000), so an
  // utterance can be spoken the moment its final byte lands.
  it("emits as soon as the header's declared length is satisfied", () => {
    const a = new UtteranceAssembler();
    const head = wavExpecting(50, [1, 2]); // 44 bytes now, 50 promised
    expect(a.push(head)).toEqual([]);
    expect(a.push(bytes(7, 7, 7))).toEqual([]); // 47 — still short
    // The byte that completes it releases it immediately: no next header, no
    // turn-end event, nothing else required.
    expect(readAll(a.push(bytes(8, 8, 8)))).toEqual([[...head, 7, 7, 7, 8, 8, 8]]);
    expect(a.complete()).toBeNull(); // nothing left buffered
  });

  it("splits two utterances packed into one chunk", () => {
    const a = new UtteranceAssembler();
    const first = wavExpecting(44, [1]);
    const second = wavExpecting(44, [2]);
    const packed = new Uint8Array([...first, ...second]);
    expect(readAll(a.push(packed))).toEqual([[...first], [...second]]);
  });

  // Fallback path: a streaming writer may leave the size field as a
  // placeholder, so the next header still has to work as an end-marker.
  it("falls back to the next header when the declared length is unusable", () => {
    const a = new UtteranceAssembler();
    const open = wav([1, 2], 0); // size field 0 — no usable length
    expect(a.push(open)).toEqual([]);
    expect(a.push(bytes(3))).toEqual([]);
    const next = wavExpecting(200, [9]);
    expect(readAll(a.push(next))).toEqual([[...open, 3]]);
    expect(read(a.complete())).toEqual([...next]); // turn end flushes the last
  });

  it("keeps a split utterance whole — only a real header starts a new one", () => {
    const a = new UtteranceAssembler();
    a.push(wavExpecting(200, [1]));
    // Continuation chunks are raw PCM with no header; they belong to the
    // utterance in progress, however they happen to be split by the socket.
    expect(a.push(bytes(2, 3))).toEqual([]);
    expect(a.push(bytes(4))).toEqual([]);
    expect(read(a.complete())).toEqual([...wavExpecting(200, [1]), 2, 3, 4]);
  });

  it("does not split on PCM that merely begins with the bytes of 'RIFF'", () => {
    const a = new UtteranceAssembler();
    const head = wavExpecting(200, [1]);
    a.push(head);
    // "RIFF" without "WAVE" at offset 8 is sample data, not a header.
    const decoy = new Uint8Array(12);
    decoy.set([0x52, 0x49, 0x46, 0x46], 0);
    expect(a.push(decoy)).toEqual([]);
    expect(read(a.complete())).toEqual([...head, ...decoy]);
  });

  it("drops a headerless fragment when joining mid-utterance", () => {
    const a = new UtteranceAssembler();
    // e.g. Hold released partway through a sentence: these bytes have no WAV
    // header and would decode to nothing, so they must never be emitted.
    expect(a.push(bytes(1, 2, 3))).toEqual([]);
    expect(a.complete()).toBeNull();
    // The next real utterance is picked up cleanly.
    const next = wavExpecting(200, [5]);
    a.push(next);
    expect(read(a.complete())).toEqual([...next]);
  });

  it("reports whether anything is buffered", () => {
    const a = new UtteranceAssembler();
    expect(a.isEmpty).toBe(true);
    a.push(wavExpecting(200, [1]));
    expect(a.isEmpty).toBe(false);
    a.complete();
    expect(a.isEmpty).toBe(true);
  });
});
