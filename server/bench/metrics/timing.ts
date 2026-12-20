/// What the listener waits for, computed from when translated audio and text
/// arrived during a session.

import type { SessionTiming, TimingScore } from "../types";

/// Timing is only real when the recording was played at the speed a person
/// speaks. Faster, the model is being measured on a talker who does not exist.
export function scoreTiming(timing: SessionTiming | null): TimingScore | null {
  if (!timing || timing.realtimeFactor !== 1 || timing.clipSeconds <= 0) return null;
  const { audio, text, clipSeconds } = timing;

  // What a phone does with the audio: play each piece as it arrives, or after
  // the piece before it if that is still playing. The end of that queue is
  // when the listener has actually heard the translation, which is later than
  // when the last bytes arrived whenever the model sends speech in bursts.
  let playHead = 0;
  let audioSeconds = 0;
  for (const mark of audio) {
    playHead = Math.max(playHead, mark.t) + mark.dur;
    audioSeconds += mark.dur;
  }

  // Average lag, without word alignment: assume the translation covers the
  // recording evenly, so the piece that completes a fraction f of the output
  // corresponds to the moment f of the recording had been spoken. Its lag is
  // how long after that moment it arrived. This is Average Lagging's "ideal
  // translator" idea (Ma et al. 2019), over time instead of token counts. It is
  // wrong for any single sentence and fair across a run, because every model is
  // measured against the same assumption on the same recordings.
  const totalChars = text.reduce((sum, mark) => sum + mark.chars, 0);
  let lag = 0;
  let seen = 0;
  for (const mark of text) {
    seen += mark.chars;
    lag += mark.chars * (mark.t - (seen / totalChars) * clipSeconds);
  }

  return {
    firstTextS: text.length > 0 ? text[0]!.t : null,
    firstAudioS: audio.length > 0 ? audio[0]!.t : null,
    avgLagS: totalChars > 0 ? lag / totalChars : null,
    finishLagS: audio.length > 0 ? playHead - clipSeconds : null,
    speechRatio: audioSeconds / clipSeconds,
  };
}
