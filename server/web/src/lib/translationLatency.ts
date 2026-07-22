/// Measures the observed gap between source-transcript and translated-
/// transcript progress. This is intentionally not presented as end-to-end
/// audio latency: output-device and playout buffering are outside these
/// data-channel timestamps. Timestamps are epoch milliseconds.
/// Port of Sources/Translation/TranslationLatency.swift.
export class TranslationLatency {
  private gapS: number | null = null;
  private latestInputTranscriptAtMs: number | null = null;

  get captionGapS(): number | null {
    return this.gapS;
  }

  recordInputTranscript(atMs: number): void {
    this.latestInputTranscriptAtMs = atMs;
  }

  recordOutputTranscript(atMs: number): void {
    if (this.latestInputTranscriptAtMs === null) return;
    this.gapS = Math.max(0, (atMs - this.latestInputTranscriptAtMs) / 1000);
  }

  reset(): void {
    this.gapS = null;
    this.latestInputTranscriptAtMs = null;
  }
}
