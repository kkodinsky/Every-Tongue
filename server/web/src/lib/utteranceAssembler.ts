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
/// with a fresh RIFF/WAVE header, and continuation chunks are bare PCM. A new
/// header means the previous utterance is finished and can be spoken now.
const RIFF = [0x52, 0x49, 0x46, 0x46]; // "RIFF"
const WAVE = [0x57, 0x41, 0x56, 0x45]; // "WAVE"

/// Both tags are checked, 8 bytes apart: PCM samples can coincidentally spell
/// "RIFF", but not "RIFF????WAVE".
function startsUtterance(chunk: Uint8Array): boolean {
  if (chunk.byteLength < 12) return false;
  return (
    RIFF.every((byte, i) => chunk[i] === byte) && WAVE.every((byte, i) => chunk[8 + i] === byte)
  );
}

export class UtteranceAssembler {
  private chunks: Uint8Array[] = [];
  private length = 0;

  get isEmpty(): boolean {
    return this.length === 0;
  }

  /// Buffers one synthesis chunk. Returns the PRECEDING utterance's bytes when
  /// this chunk opens a new one — that utterance is complete and ready to
  /// play — otherwise null.
  push(chunk: Uint8Array): ArrayBuffer | null {
    if (chunk.byteLength === 0) return null;
    const isStart = startsUtterance(chunk);
    // An utterance can only begin with a header. A bare continuation chunk
    // arriving on an empty buffer means we joined mid-utterance (releasing
    // Hold, say) — emitting that headerless fragment would just be an
    // undecodable blob, so drop it and pick up at the next header.
    if (!isStart && this.length === 0) return null;
    const finished = isStart && this.length > 0 ? this.complete() : null;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
    return finished;
  }

  /// The buffered utterance's bytes, or null if nothing was buffered. Called
  /// at the end of a turn to flush the last utterance. Always resets, so a
  /// stale utterance can never be replayed later.
  complete(): ArrayBuffer | null {
    if (this.length === 0) {
      this.chunks = [];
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
    return joined.buffer;
  }

  discard(): void {
    this.chunks = [];
    this.length = 0;
  }
}
