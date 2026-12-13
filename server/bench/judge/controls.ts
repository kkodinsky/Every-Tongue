/// Checks on the judge itself, run with every scoring pass.
///
/// A judge is a measuring instrument that can be wrong in ways that look like
/// results: too generous, and every model scores 95 and none can be told apart;
/// inattentive, and a translation of the wrong sentence passes. So before its
/// scores are believed it is handed translations whose right verdict is known
/// by construction, built from the corpus's own references:
///
///  - `reference`: the human reference, presented as the machine's output.
///    A sound judge scores it high.
///  - `unrelated`: the reference of a DIFFERENT passage. Fluent, on topic for
///    the corpus, and wrong from the first word. A sound judge scores it low.
///  - `truncated`: the first half of the reference. A sound judge notices the
///    missing half and scores it clearly below the full reference.
///
/// The reference is WITHHELD from the judge for every control. Shown the
/// reference beside a copy of itself, a judge passes by matching strings; made
/// to compare the control with the source, it passes only if it can actually
/// read both languages, which is the thing being checked.
///
/// The judge is not told these are controls, and they go through the same
/// prompt and cache as real translations.

import { rng } from "../stats";
import type { Judgement } from "../types";
import type { JudgeTask } from "./judge";

export type ControlKind = "reference" | "unrelated" | "truncated";

export interface Control {
  kind: ControlKind;
  caseKey: string;
  task: JudgeTask;
}

export interface ControlSource {
  caseKey: string;
  /// The task for this case and target, with a reference and any hypothesis.
  task: JudgeTask;
}

function firstHalf(text: string): string {
  const words = text.trim().split(/\s+/);
  return words.slice(0, Math.max(1, Math.floor(words.length / 2))).join(" ");
}

/// Up to `count` cases, each yielding the three controls. Only cases with a
/// reference of at least eight words qualify: half of a four-word sentence is
/// not a fair test of noticing an omission.
export function buildControls(sources: readonly ControlSource[], count: number, seed = 7): Control[] {
  const usable = sources.filter((s) => s.task.reference && s.task.reference.trim().split(/\s+/).length >= 8);
  const random = rng(seed);
  const order = usable
    .map((source) => ({ source, at: random() }))
    .sort((a, b) => a.at - b.at)
    .map((entry) => entry.source);
  const chosen = order.slice(0, count);
  const controls: Control[] = [];
  chosen.forEach((source, i) => {
    const reference = source.task.reference!;
    const with_ = (hypothesis: string): JudgeTask => ({ ...source.task, reference: null, hypothesis });
    controls.push({ kind: "reference", caseKey: source.caseKey, task: with_(reference) });
    controls.push({ kind: "truncated", caseKey: source.caseKey, task: with_(firstHalf(reference)) });
    // Another passage into the same target language, so the only thing wrong
    // with it is that it translates something else.
    const other = order.find(
      (candidate, j) => j !== i && candidate.task.target === source.task.target && candidate.task.reference !== reference,
    );
    if (other) controls.push({ kind: "unrelated", caseKey: source.caseKey, task: with_(other.task.reference!) });
  });
  return controls;
}

export interface ControlResult {
  control: Control;
  judgement: Judgement;
}

export interface Calibration {
  judge: string;
  /// Mean adequacy the judge gave each kind of control.
  reference: number | null;
  unrelated: number | null;
  truncated: number | null;
  /// Share of controls of each kind the judge got right.
  passReference: number | null;
  passUnrelated: number | null;
  passTruncated: number | null;
  controls: number;
  /// Controls that were built and put to the judge. More than `controls` when
  /// the judge failed to answer some.
  built: number;
  /// All three kinds were tested and each passed at least nine times in ten.
  /// False when there was nothing to test with: see `controls`.
  trusted: boolean;
}

export const REFERENCE_FLOOR = 85;
export const UNRELATED_CEILING = 30;
export const TRUNCATION_DROP = 15;

export function calibrate(judgeId: string, results: readonly ControlResult[], built = results.length): Calibration {
  const adequacy = (kind: ControlKind) => results.filter((r) => r.control.kind === kind).map((r) => r.judgement.adequacy);
  const avg = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
  const share = (flags: boolean[]) => (flags.length ? flags.filter(Boolean).length / flags.length : null);

  const fullByCase = new Map<string, number>();
  for (const r of results) if (r.control.kind === "reference") fullByCase.set(r.control.caseKey, r.judgement.adequacy);

  const passReference = share(adequacy("reference").map((a) => a >= REFERENCE_FLOOR));
  const passUnrelated = share(adequacy("unrelated").map((a) => a <= UNRELATED_CEILING));
  const passTruncated = share(
    results
      .filter((r) => r.control.kind === "truncated" && fullByCase.has(r.control.caseKey))
      .map((r) => fullByCase.get(r.control.caseKey)! - r.judgement.adequacy >= TRUNCATION_DROP),
  );
  const tested = [passReference, passUnrelated, passTruncated].filter((p): p is number => p !== null);
  return {
    judge: judgeId,
    reference: avg(adequacy("reference")),
    unrelated: avg(adequacy("unrelated")),
    truncated: avg(adequacy("truncated")),
    passReference,
    passUnrelated,
    passTruncated,
    controls: results.length,
    built,
    trusted: tested.length === 3 && tested.every((p) => p >= 0.9),
  };
}
