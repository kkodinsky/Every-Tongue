/// What a translation engine has to do to be benchmarked. Each vendor is one
/// file implementing this; nothing else in the benchmark knows their names.

import type { TranslateResult } from "../types";

export interface TranslateRequest {
  /// The recording: mono float samples at 16 kHz.
  samples: Float32Array;
  sourceLang: string;
  target: string;
}

export interface Engine {
  /// Whose service this is: "gemini-live", "openai-realtime", "azure-speech".
  /// Groups variants on a leaderboard and names the key a run needs.
  system: string;
  /// Whether this engine can translate speech in `sourceLang` into `target`.
  /// A pair it cannot do is not run and not held against it: the leaderboard
  /// shows it as unsupported, which is a fact about the product, not a score.
  supports(sourceLang: string, target: string): boolean;
  /// Names this exact configuration in records and reports: the model, plus
  /// anything set on it that could change the result.
  variant: string;
  /// Everything a reader needs to reproduce the session. Written to run.json.
  describe(): Record<string, unknown>;
  /// Rough cost of translating `clipSeconds` of speech, in US dollars. Used
  /// only for the estimate a run prints before it spends anything.
  estimateUsd(clipSeconds: number): number;
  /// Roughly how long a session for `clipSeconds` of speech stays open,
  /// including whatever the engine waits before and after the recording.
  sessionSeconds(clipSeconds: number): number;
  translate(request: TranslateRequest): Promise<TranslateResult>;
}

/// A session that never produced a result for reasons that are not the model's
/// translation: a refused key, a dead network, a setup the server would not
/// accept. Retried, and counted against reliability, never against quality.
export class SessionError extends Error {
  constructor(
    message: string,
    readonly code: number | null = null,
  ) {
    super(message);
    this.name = "SessionError";
  }
}
