/// Stage two: turn the records of a run into scores and a summary. Costs
/// nothing but the judge, and the judge's verdicts are cached, so it can be
/// rerun whenever a metric changes.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildControls, calibrate, type Calibration, type ControlResult, type ControlSource } from "./judge/controls";
import { judge, judgeKey, mqmScore, type JudgeProvider, type JudgeTask } from "./judge/judge";
import { CHECKS, passed, runChecks, type CheckName } from "./metrics/checks";
import { chrfpp, errorRate, lengthRatio, termRecall } from "./metrics/text";
import { scoreTiming } from "./metrics/timing";
import { readRecords, wasInterrupted } from "./run";
import { ALPHA, bootstrap, compare, holm, mean, type Comparison, type Interval } from "./stats";
import { BENCH_VERSION } from "./version";
import type { CorpusCase, Judgement, LoadedCorpus, RecordScore, RunRecord } from "./types";

export const METRICS = [
  "score",
  "pass",
  "numbersKept",
  "firstTextS",
  "adequacy",
  "mqm",
  "fluency",
  "chrf",
  "termRecall",
  "sourceErrorRate",
  "firstAudioS",
  "avgLagS",
  "finishLagS",
  "speechRatio",
] as const;
export type Metric = (typeof METRICS)[number];

/// The metrics two variants are tested against each other on.
export const COMPARED: readonly Metric[] = ["score", "pass", "chrf", "adequacy", "mqm"];

export function metricValue(score: RecordScore, metric: Metric): number | null {
  switch (metric) {
    case "score":
      // The headline: overlap with the reference, worth nothing when the
      // translation failed a check. A fluent sentence in the wrong language, a
      // loop, or half a sermon is not a 60; it is a miss.
      return score.chrf === null || score.pass === null || score.pass === undefined ? null : score.pass === 0 ? 0 : score.chrf;
    case "pass":
      return score.pass ?? null;
    case "numbersKept":
      return score.numbersKept ?? null;
    case "adequacy":
      return score.judge?.adequacy ?? null;
    case "fluency":
      return score.judge?.fluency ?? null;
    case "mqm":
      return score.mqm;
    case "chrf":
      return score.chrf;
    case "termRecall":
      return score.termRecall;
    case "sourceErrorRate":
      return score.sourceErrorRate;
    default:
      return score.timing?.[metric] ?? null;
  }
}

export interface GroupSummary {
  variant: string;
  /// "et→en", or "all" for every pair together.
  pair: string;
  cases: number;
  records: number;
  /// Sessions that could not run at all, after retries.
  failed: number;
  /// Sessions that ran and returned no translation.
  empty: number;
  /// Sessions the server hung up on part-way. They are scored as they came
  /// out, which is what a room would have heard, and counted here because a
  /// vendor's bad hour and a model's weakness look the same in the quality
  /// columns. `run --redo-interrupted` replaces them.
  interrupted: number;
  metrics: Record<Metric, Interval | null>;
  /// Typical gap between the best and worst trial of one case, for the two
  /// headline metrics: how much a single run of this model can be trusted.
  trialSpread: { adequacy: number | null; chrf: number | null };
  /// Check → how many translations it applied to and how many failed it.
  checks: Record<CheckName, { applied: number; failed: number }>;
}

export interface PairwiseSummary {
  pair: string;
  metric: Metric;
  a: string;
  b: string;
  comparison: Comparison;
}

export interface Summary {
  /// BENCH_VERSION at scoring time.
  version: string;
  /// The corpora as they were when this was scored.
  corpora: { name: string; hash: string; cases: number }[];
  scoredAt: string;
  judge: string | null;
  calibration: Calibration | null;
  /// Translations the judge could not give a verdict on.
  judgeFailures: number;
  /// Keys of translations left out because the recording they were made from
  /// has since been replaced in the corpus.
  stale: string[];
  groups: GroupSummary[];
  comparisons: PairwiseSummary[];
  /// variant → error category → count by severity.
  errors: Record<string, Record<string, { minor: number; major: number; critical: number }>>;
}

/// The unit a group is counted and resampled in. Within one language pair it
/// is the recording into that target. Across pairs it is the RECORDING alone:
/// the same sentence into English and into Russian is one draw from the corpus
/// heard twice, and counting it as two would narrow every interval in the
/// "all" row for no reason but arithmetic.
function unit(score: RecordScore, pair: string): string {
  return pair === "all" ? `${score.corpus}/${score.caseId}` : `${score.corpus}/${score.caseId}|${score.target}`;
}

/// Per recording and target, the mean of its trials.
function perTarget(scores: readonly RecordScore[], metric: Metric): Map<string, number> {
  const byCase = new Map<string, number[]>();
  for (const score of scores) {
    if (score.status !== "ok") continue;
    const value = metricValue(score, metric);
    if (value === null) continue;
    const id = `${score.corpus}/${score.caseId}|${score.target}`;
    byCase.set(id, [...(byCase.get(id) ?? []), value]);
  }
  return new Map([...byCase].map(([id, values]) => [id, mean(values)]));
}

/// Per unit: within a pair that is `perTarget` as it stands; across pairs, the
/// mean over a recording's targets. `only` limits it to the recording-and-
/// target entries named, which is how a comparison keeps to what BOTH variants
/// translated: a variant whose Russian session failed must not be compared on
/// its English score alone against the other's average of both.
function perCase(values: ReadonlyMap<string, number>, pair: string, only?: ReadonlySet<string>): Map<string, number> {
  const byUnit = new Map<string, number[]>();
  for (const [id, value] of values) {
    if (only && !only.has(id)) continue;
    const key = pair === "all" ? id.slice(0, id.lastIndexOf("|")) : id;
    byUnit.set(key, [...(byUnit.get(key) ?? []), value]);
  }
  return new Map([...byUnit].map(([id, list]) => [id, mean(list)]));
}

function spread(scores: readonly RecordScore[], metric: Metric): number | null {
  const byCase = new Map<string, number[]>();
  for (const score of scores) {
    const value = score.status === "ok" ? metricValue(score, metric) : null;
    if (value === null) continue;
    const id = `${score.corpus}/${score.caseId}|${score.target}`;
    byCase.set(id, [...(byCase.get(id) ?? []), value]);
  }
  const ranges = [...byCase.values()].filter((v) => v.length > 1).map((v) => Math.max(...v) - Math.min(...v));
  return ranges.length > 0 ? mean(ranges) : null;
}

/// Every pair of variants compared on each metric, over what both translated,
/// with the p-values adjusted together (Holm): every comparison in a table is
/// a chance at a false finding, so "better" means better after allowing for
/// how many were asked.
export function comparisonsFor(
  inPair: readonly RecordScore[],
  variants: readonly string[],
  metrics: readonly Metric[],
  pair: string,
): PairwiseSummary[] {
  const found: PairwiseSummary[] = [];
  for (let i = 0; i < variants.length; i++) {
    for (let j = i + 1; j < variants.length; j++) {
      for (const metric of metrics) {
        const allA = perTarget(inPair.filter((s) => s.variant === variants[i]), metric);
        const allB = perTarget(inPair.filter((s) => s.variant === variants[j]), metric);
        // Only what both translated, recording by recording and target by
        // target: anything else compares one model's easy material with the
        // other's hard material.
        const both = new Set([...allA.keys()].filter((id) => allB.has(id)));
        const a = perCase(allA, pair, both);
        const b = perCase(allB, pair, both);
        const shared = [...a.keys()].sort();
        const comparison = compare(shared.map((id) => a.get(id)!), shared.map((id) => b.get(id)!));
        if (comparison) found.push({ pair, metric, a: variants[i]!, b: variants[j]!, comparison });
      }
    }
  }
  const adjusted = holm(found.map((c) => c.comparison.p));
  found.forEach((c, i) => {
    c.comparison.p = adjusted[i]!;
    c.comparison.significant = adjusted[i]! < ALPHA;
  });
  return found;
}

export function summarize(
  scores: readonly RecordScore[],
  extra: Pick<Summary, "judge" | "calibration" | "judgeFailures"> & { stale?: string[]; corpora?: Summary["corpora"] },
  records: readonly RunRecord[] = [],
): Summary {
  const variants = [...new Set(scores.map((s) => s.variant))].sort();
  const pairs = [...new Set(scores.map((s) => `${s.sourceLang}→${s.target}`))].sort();
  const emptyKeys = new Set(records.filter((r) => r.status === "ok" && r.outputText.trim() === "").map((r) => r.key));
  const interruptedKeys = new Set(records.filter(wasInterrupted).map((r) => r.key));

  const groups: GroupSummary[] = [];
  const comparisons: PairwiseSummary[] = [];
  for (const pair of [...pairs, "all"]) {
    const inPair = scores.filter((s) => pair === "all" || `${s.sourceLang}→${s.target}` === pair);
    if (pair === "all" && pairs.length < 2) continue;
    for (const variant of variants) {
      const own = inPair.filter((s) => s.variant === variant);
      if (own.length === 0) continue;
      const metrics = {} as Record<Metric, Interval | null>;
      for (const metric of METRICS) metrics[metric] = bootstrap([...perCase(perTarget(own, metric), pair).values()]);
      groups.push({
        variant,
        pair,
        cases: new Set(own.map((s) => unit(s, pair))).size,
        records: own.length,
        failed: own.filter((s) => s.status === "failed").length,
        empty: own.filter((s) => emptyKeys.has(s.key)).length,
        interrupted: own.filter((s) => interruptedKeys.has(s.key)).length,
        metrics,
        trialSpread: { adequacy: spread(own, "adequacy"), chrf: spread(own, "chrf") },
        checks: Object.fromEntries(
          CHECKS.map((name) => {
            const applied = own.filter((s) => s.checks && s.checks[name] !== null);
            return [name, { applied: applied.length, failed: applied.filter((s) => s.checks![name] === false).length }];
          }),
        ) as GroupSummary["checks"],
      });
    }
    const inThisPair = comparisonsFor(inPair, variants, COMPARED, pair);
    comparisons.push(...inThisPair);
  }

  const errors: Summary["errors"] = {};
  for (const score of scores) {
    for (const error of score.judge?.errors ?? []) {
      const byCategory = (errors[score.variant] ??= {});
      const counts = (byCategory[error.category] ??= { minor: 0, major: 0, critical: 0 });
      counts[error.severity] += 1;
    }
  }
  return {
    version: BENCH_VERSION,
    scoredAt: new Date().toISOString(),
    ...extra,
    corpora: extra.corpora ?? [],
    stale: extra.stale ?? [],
    groups,
    comparisons,
    errors,
  };
}

/// The text metrics for one record. Pure: the judge is added by `score`.
export function scoreRecord(record: RunRecord, testCase: CorpusCase): RecordScore {
  const base = {
    key: record.key,
    variant: record.variant,
    corpus: record.corpus,
    caseId: record.caseId,
    sourceLang: record.sourceLang,
    target: record.target,
    trial: record.trial,
    status: record.status,
  };
  if (record.status !== "ok") {
    return {
      ...base, chrf: null, sourceErrorRate: null, termRecall: null, lengthRatio: null,
      checks: null, pass: null, numbersKept: null, timing: null, judge: null, mqm: null,
    };
  }
  const reference = testCase.references[record.target] ?? null;
  const checks = runChecks({
    output: record.outputText,
    target: record.target,
    transcript: testCase.transcript,
    sourceLang: record.sourceLang,
    reference,
    terms: testCase.terms?.[record.target],
    forbidden: testCase.forbidden?.[record.target],
  });
  return {
    ...base,
    checks,
    pass: passed(checks) ? 100 : 0,
    numbersKept: checks.numbers === null ? null : checks.numbers ? 100 : 0,
    chrf: reference === null ? null : chrfpp(record.outputText, reference, record.target),
    sourceErrorRate: errorRate(record.inputText, testCase.transcript, record.sourceLang),
    termRecall: termRecall(record.outputText, testCase.terms?.[record.target]),
    lengthRatio: reference === null ? null : lengthRatio(record.outputText, reference),
    timing: scoreTiming(record.timing),
    judge: null,
    mqm: null,
  };
}

export interface ScoreOptions {
  runDir: string;
  corpora: readonly LoadedCorpus[];
  judge?: JudgeProvider | null;
  /// Cases to build judge controls from. 0 skips the check; the report then
  /// says the judge was not checked.
  controls?: number;
  judgeConcurrency?: number;
  /// Wait before the one retry of a judge request. Tests set 0.
  judgeRetryDelayMs?: number;
  languageName: (code: string) => string;
  log?: (line: string) => void;
}

interface CachedVerdict {
  key: string;
  judge: string;
  judgement: Judgement;
}

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const item = items[next++];
      if (item === undefined) return;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

export async function score(options: ScoreOptions): Promise<Summary> {
  const log = options.log ?? (() => {});
  const everything = readRecords(options.runDir);
  if (everything.length === 0) throw new Error(`${options.runDir} has no records yet`);

  const cases = new Map<string, CorpusCase>();
  const audioHashes = new Map<string, string>();
  for (const corpus of options.corpora) {
    for (const testCase of corpus.manifest.cases) {
      cases.set(`${corpus.manifest.name}/${testCase.id}`, testCase);
      audioHashes.set(`${corpus.manifest.name}/${testCase.id}`, corpus.audioHashes[testCase.id]!);
    }
  }
  const scores: RecordScore[] = [];
  const tasks = new Map<string, JudgeTask>();
  // A translation of a recording that has since been replaced would be scored
  // against a transcript of something else. Leave those out, loudly: refusing
  // to score at all would strand a directory whose stale records belong to a
  // language, a model or a trial that nobody is running any more.
  const isStale = (r: RunRecord) => r.status === "ok" && audioHashes.has(`${r.corpus}/${r.caseId}`) && audioHashes.get(`${r.corpus}/${r.caseId}`) !== r.audioHash;
  const stale = everything.filter(isStale).map((r) => r.key);
  const records = everything.filter((r) => !isStale(r));
  if (stale.length > 0) {
    log(
      `LEFT OUT: ${stale.length} translation(s) made from recordings that have since changed (first: ${stale[0]}). ` +
        `To put them back, run again with the same --out and the same models, languages and trials.`,
    );
  }
  if (records.length === 0) throw new Error(`every translation in ${options.runDir} is of a recording that has since changed; run again to redo them`);
  for (const record of records) {
    const testCase = cases.get(`${record.corpus}/${record.caseId}`);
    if (!testCase) throw new Error(`record ${record.key} is for a case that is not in the corpora given`);
    scores.push(scoreRecord(record, testCase));
    if (record.status === "ok") {
      tasks.set(record.key, {
        sourceLang: record.sourceLang,
        target: record.target,
        sourceName: options.languageName(record.sourceLang),
        targetName: options.languageName(record.target),
        transcript: testCase.transcript,
        reference: testCase.references[record.target] ?? null,
        hypothesis: record.outputText,
      });
    }
  }

  let calibration: Calibration | null = null;
  let judgeFailures = 0;
  const provider = options.judge ?? null;
  if (provider) {
    const cachePath = join(options.runDir, "judgements.jsonl");
    const cache = new Map<string, Judgement>();
    if (existsSync(cachePath)) {
      for (const line of readFileSync(cachePath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as CachedVerdict;
          if (entry.judge === provider.id) cache.set(entry.key, entry.judgement);
        } catch {
          /* a line cut short by a crash: that verdict is asked for again */
        }
      }
    }
    // Identical requests in flight share one call, so two models that produced
    // the same sentence are given the same verdict, not two opinions.
    const pending = new Map<string, Promise<Judgement>>();
    const verdict = (task: JudgeTask): Promise<Judgement> => {
      const key = judgeKey(provider.id, task);
      const cached = cache.get(key);
      if (cached) return Promise.resolve(cached);
      let request = pending.get(key);
      if (!request) {
        request = judge(provider, task, options.judgeRetryDelayMs).then((judgement) => {
          cache.set(key, judgement);
          appendFileSync(cachePath, `${JSON.stringify({ key, judge: provider.id, judgement } satisfies CachedVerdict)}\n`);
          return judgement;
        });
        pending.set(key, request);
      }
      return request;
    };

    const size = options.judgeConcurrency ?? 4;
    let judged = 0;
    await pool(scores, size, async (entry) => {
      const task = tasks.get(entry.key);
      if (!task) return;
      try {
        entry.judge = await verdict(task);
        entry.mqm = mqmScore(entry.judge, task.transcript, task.hypothesis);
      } catch (e) {
        judgeFailures += 1;
        log(`judge failed on ${entry.key}: ${(e as Error).message}`);
      }
      judged += 1;
      if (judged % 25 === 0) log(`judged ${judged}/${tasks.size}`);
    });

    const wanted = options.controls ?? 12;
    if (wanted > 0) {
      const seen = new Set<string>();
      const sources: ControlSource[] = [];
      for (const record of records) {
        const caseKey = `${record.corpus}/${record.caseId}|${record.target}`;
        const task = tasks.get(record.key);
        if (!task || seen.has(caseKey)) continue;
        seen.add(caseKey);
        sources.push({ caseKey, task });
      }
      const results: ControlResult[] = [];
      const built = buildControls(sources, wanted);
      await pool(built, size, async (control) => {
        try {
          results.push({ control, judgement: await verdict(control.task) });
        } catch (e) {
          log(`judge failed on a ${control.kind} control: ${(e as Error).message}`);
        }
      });
      calibration = calibrate(provider.id, results, built.length);
    }
  }

  const corpora = options.corpora.map((c) => ({ name: c.manifest.name, hash: c.hash, cases: c.manifest.cases.length }));
  const summary = summarize(scores, { judge: provider?.id ?? null, calibration, judgeFailures, stale, corpora }, records);
  writeFileSync(join(options.runDir, "scores.jsonl"), scores.map((s) => JSON.stringify(s)).join("\n") + "\n");
  writeFileSync(join(options.runDir, "summary.json"), JSON.stringify(summary, null, 2));
  return summary;
}

export function readScores(runDir: string): RecordScore[] {
  const path = join(runDir, "scores.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RecordScore);
}
