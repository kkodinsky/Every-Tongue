import { describe, expect, it } from "vitest";
import { NO_SPOKEN_AUDIO, noteSpokenChunk, SPOKEN_GAP_MS } from "./spokenAudio";

describe("noteSpokenChunk", () => {
  it("counts the first chunk as an utterance", () => {
    const s = noteSpokenChunk(NO_SPOKEN_AUDIO, 1000, 0.5);
    expect(s.count).toBe(1);
    expect(s.lastAtMs).toBe(1000);
    expect(s.endsAtMs).toBe(1500);
  });

  it("does not count chunks that arrive while earlier audio is still queued", () => {
    // Generation outruns playback: three 500 ms chunks land 20 ms apart. That
    // is one sentence being streamed, not three utterances.
    let s = noteSpokenChunk(NO_SPOKEN_AUDIO, 1000, 0.5);
    s = noteSpokenChunk(s, 1020, 0.5);
    s = noteSpokenChunk(s, 1040, 0.5);
    expect(s.count).toBe(1);
    // Queue end accumulates from the previous end, not from arrival time.
    expect(s.endsAtMs).toBe(2500);
  });

  it("counts a new utterance once the queue has drained for the gap", () => {
    let s = noteSpokenChunk(NO_SPOKEN_AUDIO, 1000, 0.5); // ends at 1500
    s = noteSpokenChunk(s, 1500 + SPOKEN_GAP_MS + 1, 0.5);
    expect(s.count).toBe(2);
  });

  it("treats a pause shorter than the gap as the same utterance", () => {
    let s = noteSpokenChunk(NO_SPOKEN_AUDIO, 1000, 0.5); // ends at 1500
    s = noteSpokenChunk(s, 1500 + SPOKEN_GAP_MS - 1, 0.5);
    expect(s.count).toBe(1);
  });

  it("counts a whole sermon's alternating speech and pauses", () => {
    let s = NO_SPOKEN_AUDIO;
    let at = 0;
    for (let sentence = 0; sentence < 5; sentence++) {
      // Four chunks streamed back-to-back, then two seconds of silence.
      for (let chunk = 0; chunk < 4; chunk++) {
        s = noteSpokenChunk(s, at, 0.25);
        at += 30;
      }
      at = s.endsAtMs + 2000;
    }
    expect(s.count).toBe(5);
  });

  it("survives a zero-length or negative duration without moving the clock backwards", () => {
    const s = noteSpokenChunk(NO_SPOKEN_AUDIO, 1000, -1);
    expect(s.endsAtMs).toBe(1000);
    expect(s.count).toBe(1);
  });
});
