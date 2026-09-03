/// Rolling live-caption store. Nothing is persisted; only the most recent
/// `maxLines` translated lines are kept (spec: no transcript storage in v1).
///
/// Translation deltas are a continuous stream (no item ids, no done events),
/// so segmentation is ours: deltas append to the open line, and a line whose
/// trimmed text ends in sentence-final punctuation becomes final.
/// Port of Sources/Translation/CaptionBuffer.swift.
export interface CaptionLine {
  id: number;
  text: string;
  isFinal: boolean;
}

export class CaptionBuffer {
  lines: CaptionLine[] = [];
  readonly maxLines: number;
  private nextId = 0;

  constructor(maxLines = 6) {
    this.maxLines = maxLines;
  }

  applyDelta(delta: string): void {
    const last = this.lines[this.lines.length - 1];
    if (last && !last.isFinal) {
      last.text += delta;
    } else {
      this.lines.push({ id: this.nextId, text: delta, isFinal: false });
      this.nextId += 1;
      this.trim();
    }

    const open = this.lines[this.lines.length - 1];
    if (open) {
      const trimmed = open.text.trimEnd();
      const lastChar = trimmed[trimmed.length - 1];
      if (lastChar && ".!?".includes(lastChar)) {
        open.isFinal = true;
      }
    }
  }

  reset(): void {
    this.lines = [];
  }

  /// End the open line without dropping anything: the next delta starts a new
  /// one. For a session boundary — the engine's replacement socket picks up
  /// mid-sentence, and its first words must not be glued onto the tail of a
  /// sentence the old socket never finished.
  closeLine(): void {
    const last = this.lines[this.lines.length - 1];
    if (last) last.isFinal = true;
  }

  private trim(): void {
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }
}
