import { describe, expect, it } from "vitest";
import type { CaptionLine } from "./captionBuffer";
import {
  buildCaptionMessages,
  buildResyncMessages,
  isNearBottom,
  MAX_CAPTION_CHUNK_BYTES,
  NEAR_BOTTOM_PX,
  parseCaptionMessage,
  TranscriptStore,
} from "./captionSync";

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).byteLength;

describe("buildCaptionMessages", () => {
  it("sends a single snapshot on initial sync when small", () => {
    const lines: CaptionLine[] = [
      { id: 0, text: "First sentence.", isFinal: true },
      { id: 1, text: "Second", isFinal: false },
    ];
    const { messages } = buildCaptionMessages(lines);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toEqual({ lines });
  });

  it("sends nothing when unchanged", () => {
    const lines: CaptionLine[] = [{ id: 0, text: "Steady.", isFinal: true }];
    const first = buildCaptionMessages(lines);
    expect(first.messages).toHaveLength(1);

    const second = buildCaptionMessages(lines, first.cursor);
    expect(second.messages).toEqual([]);
  });

  it("sends only the changed open line and newly appended lines as a patch", () => {
    const t1: CaptionLine[] = [
      { id: 0, text: "One.", isFinal: true },
      { id: 1, text: "Two", isFinal: false },
    ];
    const first = buildCaptionMessages(t1);

    const t2: CaptionLine[] = [
      { id: 0, text: "One.", isFinal: true },
      { id: 1, text: "Two.", isFinal: true },
      { id: 2, text: "Three", isFinal: false },
    ];
    const second = buildCaptionMessages(t2, first.cursor);
    expect(second.messages).toHaveLength(1);
    expect(JSON.parse(second.messages[0]!)).toEqual({
      patch: [
        { id: 1, text: "Two.", isFinal: true },
        { id: 2, text: "Three", isFinal: false },
      ],
      lines: t2,
    });
  });

  it("chunks large transcripts (including multi-byte Cyrillic/CJK) under the byte budget", () => {
    // 250 Cyrillic sentences (~25 KB UTF-8 total) — well past 16 KiB single-frame ceiling.
    const lines: CaptionLine[] = Array.from({ length: 250 }, (_, id) => ({
      id,
      text: `В начале было Слово, и Слово было у Бога — строка ${id}.`,
      isFinal: true,
    }));

    const { messages } = buildCaptionMessages(lines);
    expect(messages.length).toBeGreaterThan(2);
    for (const frame of messages) {
      expect(byteLength(frame)).toBeLessThanOrEqual(MAX_CAPTION_CHUNK_BYTES);
    }
    // First frame is a snapshot (`lines`), subsequent frames are `patch`.
    expect(JSON.parse(messages[0]!).lines).toBeDefined();
    for (const frame of messages.slice(1)) {
      expect(JSON.parse(frame).patch).toBeDefined();
    }

    // Replaying every chunk into TranscriptStore reconstructs the exact history.
    const store = new TranscriptStore();
    for (const frame of messages) {
      const parsed = parseCaptionMessage(frame);
      expect(parsed).not.toBeNull();
      store.apply(parsed!);
    }
    expect(store.lines).toEqual(lines);
  });

  it("falls back to a full snapshot when the session resets to empty or restarts", () => {
    const t1: CaptionLine[] = [
      { id: 0, text: "Old sermon.", isFinal: true },
      { id: 1, text: "More.", isFinal: true },
    ];
    const first = buildCaptionMessages(t1);

    const cleared = buildCaptionMessages([], first.cursor);
    expect(cleared.messages).toEqual([JSON.stringify({ lines: [] })]);

    const restarted = buildCaptionMessages([{ id: 0, text: "New sermon.", isFinal: true }], first.cursor);
    expect(JSON.parse(restarted.messages[0]!)).toEqual({
      lines: [{ id: 0, text: "New sermon.", isFinal: true }],
    });
  });
});

describe("buildResyncMessages", () => {
  const lines: CaptionLine[] = [
    { id: 0, text: "Zero.", isFinal: true },
    { id: 1, text: "One.", isFinal: true },
    { id: 2, text: "Two.", isFinal: true },
    { id: 3, text: "Three.", isFinal: true },
  ];

  it("sends a full snapshot when fromId is omitted", () => {
    const { messages } = buildResyncMessages(lines);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toEqual({ lines });
  });

  it("sends only lines from fromId onward (inclusive) as a patch when found", () => {
    const { messages } = buildResyncMessages(lines, 2);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toEqual({
      patch: [
        { id: 2, text: "Two.", isFinal: true },
        { id: 3, text: "Three.", isFinal: true },
      ],
      lines,
    });
  });

  it("falls back to full sync when fromId is no longer in history", () => {
    const { messages } = buildResyncMessages(lines.slice(2), 0);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toEqual({ lines: lines.slice(2) });
  });
});

describe("TranscriptStore", () => {
  it("accumulates sliding-window snapshots from an older console without dropping earlier lines", () => {
    const store = new TranscriptStore();
    store.apply({
      kind: "snapshot",
      lines: [
        { id: 0, text: "One.", isFinal: true },
        { id: 1, text: "Two.", isFinal: true },
      ],
    });
    store.apply({
      kind: "snapshot",
      lines: [
        { id: 1, text: "Two.", isFinal: true },
        { id: 2, text: "Three.", isFinal: true },
      ],
    });
    expect(store.lines.map((l) => l.text)).toEqual(["One.", "Two.", "Three."]);
    expect(store.lastId).toBe(2);
  });

  it("detects a new session when a snapshot reuses id 0 with unrelated text", () => {
    const store = new TranscriptStore();
    store.apply({
      kind: "snapshot",
      lines: [
        { id: 0, text: "Morning service.", isFinal: true },
        { id: 1, text: "Amen.", isFinal: true },
      ],
    });
    const res = store.apply({
      kind: "snapshot",
      lines: [{ id: 0, text: "Evening service.", isFinal: true }],
    });
    expect(res.reset).toBe(true);
    expect(store.lines.map((l) => l.text)).toEqual(["Evening service."]);
  });

  it("preserves existing lines with zero churn on reconnect full sync", () => {
    const store = new TranscriptStore();
    store.apply({
      kind: "snapshot",
      lines: [
        { id: 0, text: "One.", isFinal: true },
        { id: 1, text: "Two.", isFinal: true },
      ],
    });
    const res = store.apply({
      kind: "snapshot",
      lines: [
        { id: 0, text: "One.", isFinal: true },
        { id: 1, text: "Two.", isFinal: true },
        { id: 2, text: "Three.", isFinal: true },
      ],
    });
    expect(res.reset).toBe(false);
    expect(res.changed).toEqual([{ id: 2, text: "Three.", isFinal: true }]);
    expect(res.removed).toEqual([]);
  });

  it("resets on a new sessionId even when the new opening line is a prefix of the old one", () => {
    const store = new TranscriptStore();
    store.apply({
      kind: "snapshot",
      sessionId: "sess-a",
      lines: [
        { id: 0, text: "Good morning everyone, welcome.", isFinal: true },
        { id: 1, text: "Please open to Psalm 23.", isFinal: true },
      ],
    });
    const res = store.apply({
      kind: "snapshot",
      sessionId: "sess-b",
      lines: [{ id: 0, text: "Good morning", isFinal: false }],
    });
    expect(res.reset).toBe(true);
    expect(res.removed).toEqual([0, 1]);
    expect(store.lines).toEqual([{ id: 0, text: "Good morning", isFinal: false }]);
  });

  it("includes sessionId in packed frames while respecting the byte budget", () => {
    const lines = [
      { id: 0, text: "Alpha sentence.", isFinal: true },
      { id: 1, text: "Beta sentence.", isFinal: true },
    ];
    const { messages } = buildCaptionMessages(lines, undefined, 120, "sess-42");
    expect(messages.length).toBeGreaterThan(0);
    for (const frame of messages) {
      expect(new TextEncoder().encode(frame).byteLength).toBeLessThanOrEqual(120);
      const parsed = parseCaptionMessage(frame);
      expect(parsed?.sessionId).toBe("sess-42");
    }
  });

  it("enforces maxLines by trimming the oldest ids", () => {
    const store = new TranscriptStore(3);
    store.apply({
      kind: "patch",
      lines: [
        { id: 0, text: "A.", isFinal: true },
        { id: 1, text: "B.", isFinal: true },
        { id: 2, text: "C.", isFinal: true },
        { id: 3, text: "D.", isFinal: true },
      ],
    });
    expect(store.lines.map((l) => l.id)).toEqual([1, 2, 3]);
  });
});

describe("parseCaptionMessage", () => {
  it("returns null for malformed or unrelated payloads", () => {
    expect(parseCaptionMessage("{bad json")).toBeNull();
    expect(parseCaptionMessage(JSON.stringify({ toldDesk: true }))).toBeNull();
    expect(parseCaptionMessage(JSON.stringify({ lines: "nope" }))).toBeNull();
  });
});

describe("isNearBottom", () => {
  it("returns true within NEAR_BOTTOM_PX of the bottom and false when scrolled up", () => {
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);
    expect(
      isNearBottom({
        scrollHeight: 1000,
        scrollTop: 600 - (NEAR_BOTTOM_PX - 1),
        clientHeight: 400,
      }),
    ).toBe(true);
    expect(
      isNearBottom({
        scrollHeight: 1000,
        scrollTop: 600 - NEAR_BOTTOM_PX,
        clientHeight: 400,
      }),
    ).toBe(false);
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 0, clientHeight: 400 })).toBe(false);
  });
});
