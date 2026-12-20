/// Shapes shared by every stage of the benchmark: the corpus a run reads, the
/// record a run writes for each translation, and the score computed from it.
///
/// The stages are separate on purpose. Running costs money and takes real time
/// (a live model hears audio at 1x); scoring and reporting are free and can be
/// redone as often as the metrics change, from the records already on disk.

import type { CheckResults } from "./metrics/checks";

/// One thing to translate: a recording, what is said in it, and what a good
/// translation says.
export interface CorpusCase {
  id: string;
  /// Path to the recording, relative to the corpus directory. WAV.
  audio: string;
  /// Language spoken in the recording, as a code from GEMINI_TARGETS.
  sourceLang: string;
  /// What is said, in the source language. Checked by a person: it is the
  /// ground truth for both the model's hearing and the judge.
  transcript: string;
  /// Target language code → a reference translation. A target with no entry is
  /// still run and still judged (against the transcript); it only gets no
  /// reference-overlap score.
  references: Record<string, string>;
  /// Target language code → terms that have to appear in the translation
  /// (names, books of the Bible, a church's own vocabulary). `a|b` accepts
  /// either spelling.
  terms?: Record<string, string[]>;
  /// Target language code → terms that must NOT appear: a known mistranslation,
  /// a source-language word left untranslated. `a|b` forbids both.
  forbidden?: Record<string, string[]>;
  /// Free labels for slicing a report: "scripture", "names", "noisy".
  tags?: string[];
}

export interface CorpusManifest {
  name: string;
  description: string;
  /// Where the material came from and under what terms.
  source?: string;
  license?: string;
  cases: CorpusCase[];
}

export interface LoadedCorpus {
  dir: string;
  manifest: CorpusManifest;
  /// Case id → sha256 of its recording's bytes.
  audioHashes: Record<string, string>;
  /// sha256 over the manifest and every recording, so two runs can be shown to
  /// have heard the same thing.
  hash: string;
}

/// When a piece of translated speech arrived, in seconds since the first input
/// chunk was sent, and how long it plays for.
export interface AudioMark {
  t: number;
  dur: number;
}

/// When a piece of translated text arrived, and how many characters it added.
export interface TextMark {
  t: number;
  chars: number;
}

export interface SessionTiming {
  /// Milliseconds from opening the socket to `setupComplete`.
  setupMs: number | null;
  /// How fast the recording was played to the model. Timing metrics are only
  /// meaningful at 1.
  realtimeFactor: number;
  clipSeconds: number;
  audio: AudioMark[];
  text: TextMark[];
  /// Times the server hung up mid-recording and the session was reopened.
  reconnects: number;
  closes: string[];
  /// Whether the session ran with the session-cap lift the console asks for,
  /// or had to drop it because the model refused. Absent for engines without one.
  capLifted?: boolean;
}

export interface TranslateResult {
  /// The model's own transcript of what it heard.
  inputText: string;
  /// The model's own transcript of what it said.
  outputText: string;
  /// Translated speech, PCM16 at `outputRate`.
  outputPcm: Buffer;
  outputRate: number;
  timing: SessionTiming;
}

export type RecordStatus = "ok" | "failed";

/// One translation by one variant: a line of `records.jsonl`.
export interface RunRecord {
  /// variant | corpus/case | target | trial. Unique in a run directory.
  key: string;
  variant: string;
  corpus: string;
  caseId: string;
  sourceLang: string;
  target: string;
  trial: number;
  startedAt: string;
  /// Fingerprint of the recording that was played. A record whose recording
  /// has since been replaced is redone by `run` and refused by `score`.
  audioHash: string;
  status: RecordStatus;
  /// Sessions it took. More than 1 means an earlier one failed on connect.
  attempts: number;
  error?: string;
  inputText: string;
  outputText: string;
  /// Path of the translated audio, relative to the run directory.
  audioFile?: string;
  timing: SessionTiming | null;
}

export interface TimingScore {
  /// Seconds from the first input chunk to the first translated text. Every
  /// engine has this one; an engine that returns text only has no first audio.
  firstTextS: number | null;
  /// Seconds from the first input chunk to the first translated audio.
  firstAudioS: number | null;
  /// How far behind the speaker the listener is on average, in seconds. See
  /// metrics/timing.ts for what "behind" means without word alignment.
  avgLagS: number | null;
  /// Seconds after the recording ended that the listener finished hearing it.
  finishLagS: number | null;
  /// Translated speech seconds per second of recording. Above 1 over a long
  /// recording means the translation cannot keep up.
  speechRatio: number | null;
}

export interface JudgeError {
  category: string;
  severity: "minor" | "major" | "critical";
  source: string;
  output: string;
  note: string;
}

export interface Judgement {
  /// 0 to 100: how much of the meaning arrived.
  adequacy: number;
  /// 0 to 100: how natural the translation reads in the target language.
  fluency: number;
  errors: JudgeError[];
  summary: string;
}

/// One record, scored: a line of `scores.jsonl`.
export interface RecordScore {
  key: string;
  variant: string;
  corpus: string;
  caseId: string;
  sourceLang: string;
  target: string;
  trial: number;
  status: RecordStatus;
  /// chrF++ against the reference, 0 to 100. Null without a reference.
  chrf: number | null;
  /// Error rate of the model's hearing against the transcript: words, or
  /// characters for languages written without spaces. 0 is perfect.
  sourceErrorRate: number | null;
  /// Share of required terms that appear, 0 to 1. Null when none are listed.
  termRecall: number | null;
  /// Translation length over reference length, in characters.
  lengthRatio: number | null;
  /// Each pass-or-fail check: true, false, or null where it does not apply.
  /// See metrics/checks.ts. Absent on a session that could not run.
  checks: CheckResults | null;
  /// 100 if every gating check passed, 0 if any failed. A number so that it
  /// averages into a pass rate like any other metric.
  pass: number | null;
  /// 100 or 0: every number the reference writes in digits is in the
  /// translation. Null when the reference has none.
  numbersKept: number | null;
  timing: TimingScore | null;
  judge: Judgement | null;
  /// 0 to 100, from the judge's error list alone. See judge/judge.ts.
  mqm: number | null;
}
