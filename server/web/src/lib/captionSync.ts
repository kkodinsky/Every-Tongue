/// Wire protocol and client-side store for full-session listener transcripts.
///
/// The console keeps up to DEFAULT_MAX_HISTORY lines per feed. Sending the
/// entire transcript on every tick would exceed the cross-browser 16 KiB
/// RTCDataChannel message ceiling after a few minutes of a sermon, so:
///   - Initial sync (and full resync) chunks the history under
///     MAX_CAPTION_CHUNK_BYTES: when everything fits in one frame it is sent as
///     `{ lines }`; when chunked, frame 0 sends `{ patch: chunk0, lines: tail }`
///     and remaining chunks send `{ patch }`.
///   - Subsequent ticks send only the lines that changed or were appended since
///     the peer's last cursor, as `{ patch: delta, lines: tail }`.
///   - Including the trailing 6-line `lines` window on patch/chunked frames
///     keeps older cached `/listen` tabs (which only read `lines`) live and
///     current through a deploy, while updated `/listen` tabs prefer `patch`
///     and assemble the full 2,000-line scrollable transcript.
///   - A waking phone may ask `{ resync: true, fromId }` to catch up from its
///     last known line id without re-sending earlier history.
import { DEFAULT_MAX_HISTORY, type CaptionLine } from "./captionBuffer";

/// Safe per-message UTF-8 byte budget for WebRTC RTCDataChannel.
/// 16 KiB is the cross-browser interop ceiling; 12 KiB leaves headroom for
/// framing and multi-byte UTF-8.
export const MAX_CAPTION_CHUNK_BYTES = 12_000;

export const MAX_TRANSCRIPT_LINES = DEFAULT_MAX_HISTORY;

/// Trailing sliding window piggybacked as `lines` on patch/chunked frames so
/// an older cached `/listen` tab that ignores `patch` still renders live captions.
const LEGACY_WINDOW_LINES = 6;

/// Distance in px from the bottom of the caption box that still counts as
/// "following live". Matches the console's own scroll-follow tolerance.
export const NEAR_BOTTOM_PX = 48;

const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/// Snapshot of the last state pushed to a single listener peer, so unchanged
/// ticks cost zero messages and incremental ticks send only the diff.
export interface CaptionSyncCursor {
  firstId: number;
  lastId: number;
  lastText: string;
  lastFinal: boolean;
  count: number;
}

const EMPTY_CURSOR: CaptionSyncCursor = {
  firstId: -1,
  lastId: -1,
  lastText: "",
  lastFinal: true,
  count: 0,
};

function cursorFor(lines: CaptionLine[]): CaptionSyncCursor {
  if (lines.length === 0) return EMPTY_CURSOR;
  const first = lines[0]!;
  const last = lines[lines.length - 1]!;
  return {
    firstId: first.id,
    lastId: last.id,
    lastText: last.text,
    lastFinal: last.isFinal,
    count: lines.length,
  };
}

/// Splits `lines` into JSON frames whose UTF-8 byte length stays within
/// `maxBytes` (unless a single line alone exceeds `maxBytes`, in which case
/// that line goes in its own frame so progress is never blocked).
function packFrames(
  lines: CaptionLine[],
  firstKey: "lines" | "patch",
  maxBytes: number,
  sessionId?: string,
  legacyTail?: CaptionLine[],
): string[] {
  const sidField = sessionId ? `,"sessionId":${JSON.stringify(sessionId)}` : "";
  const sidBytes = sidField ? utf8Bytes(sidField) : 0;
  if (lines.length === 0) {
    return firstKey === "lines" ? [`{"lines":[]${sidField}}`] : [];
  }

  // Fast path: full sync that fits in a single `{ lines }` frame works natively
  // for both updated and legacy `/listen` pages.
  if (firstKey === "lines") {
    const single = `{"lines":${JSON.stringify(lines)}${sidField}}`;
    if (utf8Bytes(single) <= maxBytes) {
      return [single];
    }
  }

  // When chunking a full sync or sending incremental patches, carry the latest
  // 6-line `lines` tail on the first frame (when it fits inside the budget) so
  // any older cached `/listen` tab keeps showing live captions.
  const tail = legacyTail && legacyTail.length > 0 ? legacyTail.slice(-LEGACY_WINDOW_LINES) : null;
  const tailField = tail ? `,"lines":${JSON.stringify(tail)}` : "";
  const tailBytes = tailField ? utf8Bytes(tailField) : 0;

  const frames: string[] = [];
  let chunk: string[] = [];
  let includeTail = tailBytes > 0 && 12 + sidBytes + tailBytes < maxBytes;
  // Wrapper overhead: `{"patch":[]}` is 12 ASCII bytes plus optional fields.
  let bytes = 12 + sidBytes + (includeTail ? tailBytes : 0);

  const flush = () => {
    if (chunk.length === 0) return;
    const extra = includeTail ? tailField : "";
    frames.push(`{"patch":[${chunk.join(",")}]${extra}${sidField}}`);
    includeTail = false;
    chunk = [];
    bytes = 12 + sidBytes;
  };

  for (const line of lines) {
    const serialized = JSON.stringify(line);
    const lineBytes = utf8Bytes(serialized);
    const addedBytes = chunk.length === 0 ? lineBytes : lineBytes + 1;
    if (chunk.length > 0 && bytes + addedBytes > maxBytes) {
      flush();
    }
    chunk.push(serialized);
    bytes += chunk.length === 1 ? lineBytes : lineBytes + 1;
  }
  flush();
  return frames;
}

/// Computes the wire frames to send to one peer for `lines`, given what that
/// peer has already received (`prev`). Returns an empty `messages` array when
/// nothing has changed.
export function buildCaptionMessages(
  lines: CaptionLine[],
  prev?: CaptionSyncCursor,
  maxBytes = MAX_CAPTION_CHUNK_BYTES,
  sessionId?: string,
): { messages: string[]; cursor: CaptionSyncCursor } {
  const next = cursorFor(lines);

  if (lines.length === 0) {
    if (prev && prev.count === 0) return { messages: [], cursor: prev };
    return { messages: packFrames([], "lines", maxBytes, sessionId), cursor: next };
  }

  // Incremental path: the peer already has an earlier prefix of this same
  // session (line ids are strictly increasing, and only the last previously
  // sent line can have mutated).
  if (prev && prev.count > 0 && next.firstId >= prev.firstId && next.lastId >= prev.lastId) {
    const prevLastIdx = lines.findIndex((l) => l.id === prev.lastId);
    const trimmedPastPrev = next.firstId > prev.lastId;
    if (prevLastIdx !== -1 || trimmedPastPrev) {
      const delta: CaptionLine[] = [];
      if (prevLastIdx !== -1) {
        const current = lines[prevLastIdx]!;
        if (current.text !== prev.lastText || current.isFinal !== prev.lastFinal) {
          delta.push(current);
        }
        for (let i = prevLastIdx + 1; i < lines.length; i++) {
          delta.push(lines[i]!);
        }
      } else {
        // Every line currently in history is newer than what the peer last saw.
        delta.push(...lines);
      }
      if (delta.length === 0) return { messages: [], cursor: next };
      return { messages: packFrames(delta, "patch", maxBytes, sessionId, lines), cursor: next };
    }
  }

  // Full sync (initial join, resync, or session reset).
  return { messages: packFrames(lines, "lines", maxBytes, sessionId, lines), cursor: next };
}

/// Computes the wire frames for a listener's resync request. When `fromId` is
/// supplied and still present in `lines`, sends only lines from `fromId`
/// onward (inclusive, so an open line that grew while locked is updated);
/// otherwise falls back to a full chunked sync.
export function buildResyncMessages(
  lines: CaptionLine[],
  fromId?: number,
  maxBytes = MAX_CAPTION_CHUNK_BYTES,
  sessionId?: string,
): { messages: string[]; cursor: CaptionSyncCursor } {
  if (typeof fromId === "number" && lines.length > 0) {
    const startIdx = lines.findIndex((l) => l.id >= fromId);
    if (startIdx !== -1 && lines[startIdx]!.id === fromId) {
      return {
        messages: packFrames(lines.slice(startIdx), "patch", maxBytes, sessionId, lines),
        cursor: cursorFor(lines),
      };
    }
  }
  return buildCaptionMessages(lines, undefined, maxBytes, sessionId);
}

export type CaptionMessage =
  | { kind: "snapshot"; lines: CaptionLine[]; sessionId?: string }
  | { kind: "patch"; lines: CaptionLine[]; sessionId?: string };

function parseLines(raw: unknown): CaptionLine[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    return typeof e["id"] === "number" && typeof e["text"] === "string"
      ? [{ id: e["id"], text: e["text"], isFinal: e["isFinal"] === true }]
      : [];
  });
}

/// Parses an incoming caption data-channel payload. Returns null for anything
/// malformed so a bad frame never blanks a listener's screen.
export function parseCaptionMessage(data: unknown): CaptionMessage | null {
  try {
    const parsed = JSON.parse(String(data)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const rawSid = parsed["sessionId"];
    const sessionId = typeof rawSid === "string" && rawSid.length > 0 ? rawSid : undefined;
    // Prefer `patch` over `lines` when both are present: `lines` on a patch
    // frame is the trailing 6-line compatibility window for older `/listen` tabs.
    const patch = parseLines(parsed["patch"]);
    if (patch !== null) {
      return sessionId ? { kind: "patch", lines: patch, sessionId } : { kind: "patch", lines: patch };
    }
    const snapshot = parseLines(parsed["lines"]);
    if (snapshot !== null) {
      return sessionId ? { kind: "snapshot", lines: snapshot, sessionId } : { kind: "snapshot", lines: snapshot };
    }
    return null;
  } catch {
    return null;
  }
}

export interface TranscriptApplyResult {
  /// Lines that were newly added or whose text/isFinal changed, in ascending id order.
  changed: CaptionLine[];
  /// Line ids dropped because the session reset or exceeded `maxLines`.
  removed: number[];
  /// True when the store was cleared (empty snapshot or new session detected).
  reset: boolean;
}

/// Listener-side full-session transcript store.
///
/// Upserts lines by id and retains the full history up to `maxLines` so
/// congregants can scroll back through the entire sermon — even when receiving
/// chunked history, incremental patches, reconnect resyncs, or sliding-window
/// snapshots from an older console.
export class TranscriptStore {
  private readonly byId = new Map<number, CaptionLine>();
  private sessionId: string | null = null;
  readonly maxLines: number;

  constructor(maxLines = MAX_TRANSCRIPT_LINES) {
    this.maxLines = maxLines;
  }

  get size(): number {
    return this.byId.size;
  }

  get lastId(): number | null {
    let max: number | null = null;
    for (const id of this.byId.keys()) {
      if (max === null || id > max) max = id;
    }
    return max;
  }

  get lines(): CaptionLine[] {
    return [...this.byId.values()].sort((a, b) => a.id - b.id);
  }

  clear(): void {
    this.byId.clear();
    this.sessionId = null;
  }

  apply(msg: CaptionMessage): TranscriptApplyResult {
    let reset = false;
    const removed: number[] = [];

    // Authoritative session boundary: when the console sends a new sessionId
    // (page reload or new room session), clear the previous transcript so old
    // and new line ids can never interleave — even if both sermons start with
    // similar words.
    if (msg.sessionId) {
      if (this.sessionId !== null && msg.sessionId !== this.sessionId) {
        if (this.byId.size > 0) {
          removed.push(...this.byId.keys());
          this.byId.clear();
          reset = true;
        }
      }
      this.sessionId = msg.sessionId;
    }

    if (msg.kind === "snapshot" && msg.lines.length === 0) {
      if (this.byId.size > 0) {
        removed.push(...this.byId.keys());
        this.byId.clear();
        reset = true;
      }
      return { changed: [], removed, reset };
    }

    // Legacy fallback for consoles that do not send sessionId: if a snapshot
    // reuses an existing id with unrelated text, clear the previous sermon.
    if (!msg.sessionId && msg.kind === "snapshot" && msg.lines.length > 0 && this.byId.size > 0) {
      const first = msg.lines[0]!;
      const existing = this.byId.get(first.id);
      if (
        existing &&
        existing.text !== first.text &&
        !first.text.startsWith(existing.text) &&
        !existing.text.startsWith(first.text)
      ) {
        removed.push(...this.byId.keys());
        this.byId.clear();
        reset = true;
      }
    }

    const changed: CaptionLine[] = [];
    for (const line of msg.lines) {
      const existing = this.byId.get(line.id);
      if (!existing || existing.text !== line.text || existing.isFinal !== line.isFinal) {
        const copy: CaptionLine = { id: line.id, text: line.text, isFinal: line.isFinal };
        this.byId.set(line.id, copy);
        changed.push(copy);
      }
    }

    // Enforce memory cap by dropping the oldest line ids.
    if (this.byId.size > this.maxLines) {
      const ids = [...this.byId.keys()].sort((a, b) => a - b);
      const dropCount = ids.length - this.maxLines;
      for (let i = 0; i < dropCount; i++) {
        const id = ids[i]!;
        this.byId.delete(id);
        removed.push(id);
      }
    }

    changed.sort((a, b) => a.id - b.id);
    return { changed, removed, reset };
  }
}

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/// True when the reader is at (or within `threshold` px of) the bottom of the
/// transcript pane and should continue auto-scrolling as new words arrive.
export function isNearBottom(metrics: ScrollMetrics, threshold = NEAR_BOTTOM_PX): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold;
}
