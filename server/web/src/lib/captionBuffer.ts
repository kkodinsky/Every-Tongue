/// Live-caption store. Nothing is persisted to disk; `lines` keeps the most
/// recent `maxLines` translated lines for the console's fixed-height Loom, and
/// `history` retains the full session transcript (up to `maxHistory`) so
/// listeners on `/listen` can scroll back through everything said so far.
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

/// Generous session-length ceiling (~3+ hours of continuous speech) so memory
/// stays bounded even if a console is left live all day.
export const DEFAULT_MAX_HISTORY = 2000;

let nextBufferSession = 0;

function makeBufferSessionId(): string {
  nextBufferSession += 1;
  return `buf-${Date.now().toString(36)}-${nextBufferSession.toString(36)}`;
}

export class CaptionBuffer {
  lines: CaptionLine[] = [];
  history: CaptionLine[] = [];
  /// Identifies this feed's transcript lifecycle. Rotated on construction and
  /// `reset()` so restarting a feed (including an on-demand language feed)
  /// gives listeners a fresh session boundary even when line ids restart at 0.
  sessionId: string = makeBufferSessionId();
  readonly maxLines: number;
  readonly maxHistory: number;
  private nextId = 0;

  constructor(maxLines = 6, maxHistory = DEFAULT_MAX_HISTORY) {
    this.maxLines = maxLines;
    this.maxHistory = Math.max(maxLines, maxHistory);
  }

  applyDelta(delta: string): void {
    const last = this.lines[this.lines.length - 1];
    if (last && !last.isFinal) {
      last.text += delta;
    } else {
      const line: CaptionLine = { id: this.nextId, text: delta, isFinal: false };
      this.nextId += 1;
      this.lines.push(line);
      this.history.push(line);
      this.trim();
    }

    const open = this.lines[this.lines.length - 1];
    if (open) {
      const trimmed = open.text.trimEnd();
      const lastChar = trimmed[trimmed.length - 1];
      if (lastChar && ".!?。！？।".includes(lastChar)) {
        open.isFinal = true;
      }
    }
  }

  reset(): void {
    this.lines = [];
    this.history = [];
    this.sessionId = makeBufferSessionId();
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
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
  }
}
