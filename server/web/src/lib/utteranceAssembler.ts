/// Accumulates one utterance's synthesized audio chunks and hands them over as
/// a single buffer when that utterance's synthesis finishes.
///
/// This exists as its own unit because getting the flush *timing* wrong is
/// subtle and audible: Azure fires `recognized` (final text) BEFORE it streams
/// the synthesized audio for the same utterance, so flushing on `recognized`
/// emits the *previous* utterance's audio — captions on time, speech one line
/// behind. The buffer must only be completed on synthesis-completed.
export class UtteranceAssembler {
  private chunks: Uint8Array[] = [];
  private length = 0;

  get isEmpty(): boolean {
    return this.length === 0;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
  }

  /// The finished utterance's bytes, or null if nothing was buffered. Always
  /// resets, so a stale utterance can never be replayed later.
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
