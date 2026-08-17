/// Counting utterances in a stream of generated speech, so the console can
/// answer "is the room hearing anything?" on an engine that never says so.
///
/// The Live screen's OUTPUT readout (Flowing / Silent, N spoken, last N s ago)
/// exists because a service once ran to the end with healthy captions and a
/// silent house — captions come from the recognizer, and the recognizer is
/// happy long after playback has stopped. Azure reported utterances directly
/// and was the only engine that ever filled this in; removing it (2026-08-17)
/// left the readout permanently rendering "no utterance data on this engine"
/// on both remaining engines. This is how Gemini fills it in instead.
///
/// Gemini's Live socket carries no turn boundary we are willing to count on —
/// `turnComplete` is not in the tested message parser, and a counter wired to a
/// field that never arrives would sit at zero while audio played, which reads
/// as broken and is worse than no number. So the boundary is derived from the
/// audio itself, which is observable and always present.
export interface SpokenAudio {
  /// Utterances counted so far.
  count: number;
  /// When everything received so far will have finished playing.
  endsAtMs: number;
  /// When audio last arrived — what the UI's "last N s ago" reads.
  lastAtMs: number | null;
}

export const NO_SPOKEN_AUDIO: SpokenAudio = { count: 0, endsAtMs: 0, lastAtMs: null };

/// How much silence separates one utterance from the next.
///
/// Generated speech arrives FASTER than realtime — several chunks of one
/// sentence can land in the same tick — so the gap between arrivals says
/// nothing about the gap between sentences. What separates two utterances is
/// the generator going quiet for longer than the audio it had already handed
/// over: the queue drained, then more speech began. 750 ms clears the jitter of
/// a busy socket and sits well under the pause between two spoken sentences.
export const SPOKEN_GAP_MS = 750;

/// Fold one chunk of generated audio into the running tally.
///
/// Pure, and takes its clock as an argument, because the count is telemetry the
/// operator will act on — it has to be testable without a socket or a service.
export function noteSpokenChunk(
  prior: SpokenAudio,
  atMs: number,
  durationS: number,
  gapMs: number = SPOKEN_GAP_MS,
): SpokenAudio {
  const durationMs = Math.max(0, durationS) * 1000;
  // First audio of the session is always a new utterance; after that, only
  // audio that arrives once the queue has been drained for `gapMs`.
  const startsUtterance = prior.lastAtMs === null || atMs > prior.endsAtMs + gapMs;
  return {
    count: prior.count + (startsUtterance ? 1 : 0),
    // A chunk arriving while earlier audio is still queued extends that run
    // from where the queue ends; one arriving after it drained starts from now.
    endsAtMs: Math.max(atMs, prior.endsAtMs) + durationMs,
    lastAtMs: atMs,
  };
}
