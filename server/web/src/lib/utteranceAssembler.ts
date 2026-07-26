/// Accumulates one utterance's synthesized audio chunks and hands them over as
/// a single buffer when that utterance ends.
///
/// This exists as its own unit because getting the flush *timing* wrong is
/// subtle and audible, and Azure gives two misleading signals:
///
///  - `recognized` (final text) fires BEFORE the audio for the same utterance
///    is streamed, so flushing there emits the *previous* utterance — captions
///    on time, speech one line behind.
///  - `SynthesizingAudioCompleted` fires once per TURN, not per utterance. A
///    turn spans many sentences, so waiting for it buffers several complete
///    WAVs into one blob whose RIFF header still describes only the first —
///    decoders then play at most that first sentence, minutes late, and during
///    a continuous service the event may not arrive for many minutes at all.
///    (Verified on a live ru-RU→en session: three sentences, three RIFF WAVs,
///    one completed event at the end.)
///
/// So the real boundary is the audio itself: Azure prefixes every utterance
/// with a fresh RIFF/WAVE header, and continuation chunks are bare PCM.
///
/// That header also states the utterance's exact byte length, which is what
/// makes this fast enough to preach over. Treating the NEXT header as the only
/// end-marker costs a full sentence of latency — the last thing said before any
/// pause sits buffered until the speaker starts talking again. Reading the
/// declared length means an utterance is spoken the moment its final byte
/// lands. The next-header rule stays as the fallback for a header that doesn't
/// declare a usable length.
const RIFF = [0x52, 0x49, 0x46, 0x46]; // "RIFF"
const WAVE = [0x57, 0x41, 0x56, 0x45]; // "WAVE"
const HEADER_MIN = 44; // RIFF/WAVE + fmt + data chunk headers
const SANE_MAX = 64 * 1024 * 1024;

/// Both tags are checked, 8 bytes apart: PCM samples can coincidentally spell
/// "RIFF", but not "RIFF????WAVE".
function startsUtterance(chunk: Uint8Array): boolean {
  if (chunk.byteLength < 12) return false;
  return (
    RIFF.every((byte, i) => chunk[i] === byte) && WAVE.every((byte, i) => chunk[8 + i] === byte)
  );
}

/// Total bytes this utterance will occupy, from the RIFF size field (which
/// counts everything after itself). Null when the value isn't usable — a
/// streaming writer may emit 0 or 0xFFFFFFFF as a placeholder, and we must not
/// cut an utterance short on a bogus number.
function declaredLength(chunk: Uint8Array): number | null {
  const riffSize = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength).getUint32(4, true);
  const total = riffSize + 8;
  if (riffSize === 0 || total < HEADER_MIN || total > SANE_MAX) return null;
  return total;
}

export class UtteranceAssembler {
  private chunks: Uint8Array[] = [];
  private length = 0;
  /// Byte count this utterance's header promised, when it gave a usable one.
  private expected: number | null = null;

  get isEmpty(): boolean {
    return this.length === 0;
  }

  /// Buffers one synthesis chunk and returns every utterance that is now
  /// complete and ready to speak, in order. Usually 0 or 1 — a list because a
  /// single chunk can both finish the utterance in progress (via the fallback
  /// next-header rule) and carry a whole short one of its own.
  push(chunk: Uint8Array): ArrayBuffer[] {
    if (chunk.byteLength === 0) return [];
    const done: ArrayBuffer[] = [];
    let rest: Uint8Array | null = chunk;

    while (rest !== null && rest.byteLength > 0) {
      const piece: Uint8Array = rest;
      rest = null;
      const isStart = startsUtterance(piece);
      // An utterance can only begin with a header. A bare continuation chunk
      // arriving on an empty buffer means we joined mid-utterance (releasing
      // Hold, say) — emitting that headerless fragment would just be an
      // undecodable blob, so drop it and pick up at the next header.
      if (!isStart && this.length === 0) break;
      if (isStart) {
        // Fallback boundary: a new header ends whatever preceded it.
        if (this.length > 0) {
          const previous = this.complete();
          if (previous) done.push(previous);
        }
        this.expected = declaredLength(piece);
      }
      this.chunks.push(piece);
      this.length += piece.byteLength;

      if (this.expected !== null && this.length >= this.expected) {
        // Trim any overshoot back off and re-run it as the next utterance's
        // opening bytes, so two utterances packed into one chunk can never be
        // glued into a single undecodable blob.
        const overshoot = this.length - this.expected;
        if (overshoot > 0) {
          const last = this.chunks[this.chunks.length - 1]!;
          this.chunks[this.chunks.length - 1] = last.subarray(0, last.byteLength - overshoot);
          this.length -= overshoot;
          rest = last.subarray(last.byteLength - overshoot);
        }
        const utterance = this.complete();
        if (utterance) done.push(utterance);
      }
    }
    return done;
  }

  /// The buffered utterance's bytes, or null if nothing was buffered. Called
  /// at the end of a turn to flush the last utterance. Always resets, so a
  /// stale utterance can never be replayed later.
  complete(): ArrayBuffer | null {
    if (this.length === 0) {
      this.chunks = [];
      this.expected = null;
      return null;
    }
    const joined = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.chunks = [];
    this.length = 0;
    this.expected = null;
    return joined.buffer;
  }

  discard(): void {
    this.chunks = [];
    this.length = 0;
    this.expected = null;
  }
}
