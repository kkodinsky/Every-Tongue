/// Stage three: a report a person can read and argue with. Markdown, written
/// from the summary and scores already on disk.

import { CHECKS, failures as failedChecks, type CheckName } from "./metrics/checks";
import { minRecordingsFor, type Interval } from "./stats";
import { metricValue, type GroupSummary, type Metric, type Summary } from "./score";
import type { CorpusCase, RecordScore, RunRecord } from "./types";

const HEADINGS: Record<Metric, string> = {
  score: "Score (0-100)",
  pass: "Checks passed",
  numbersKept: "Numbers kept",
  firstTextS: "First text (s)",
  adequacy: "Meaning (judge, 0-100)",
  mqm: "MQM (judge errors, 0-100)",
  fluency: "Fluency (judge, 0-100)",
  chrf: "chrF++ vs reference",
  termRecall: "Required terms",
  sourceErrorRate: "Hearing error rate",
  firstAudioS: "First audio (s)",
  avgLagS: "Average lag (s)",
  finishLagS: "Finish lag (s)",
  speechRatio: "Speech per second of source",
};

const CHECK_HEADINGS: Record<CheckName, string> = {
  spoke: "Said nothing",
  language: "Wrong language",
  notEcho: "Repeated the speaker",
  noLoop: "Stuck in a loop",
  complete: "Dropped or added half",
  terms: "Missed a required term",
  forbidden: "Used a forbidden term",
  numbers: "Lost a number (not scored)",
};

function interval(value: Interval | null, digits = 1, scale = 1): string {
  if (!value) return "n/a";
  const f = (v: number) => (v * scale).toFixed(digits);
  return value.n > 1 ? `${f(value.mean)} (${f(value.low)} to ${f(value.high)})` : f(value.mean);
}

function cell(group: GroupSummary, metric: Metric): string {
  const value = group.metrics[metric];
  if (metric === "termRecall" || metric === "sourceErrorRate") return value ? `${interval(value, 1, 100)}%` : "n/a";
  if (metric === "pass" || metric === "numbersKept") return value ? `${interval(value, 0)}%` : "n/a";
  if (metric === "speechRatio") return interval(value, 2);
  return interval(value, metric.endsWith("S") ? 2 : 1);
}

function table(headers: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|") || "(nothing)";

export interface ReportInput {
  summary: Summary;
  scores: readonly RecordScore[];
  records: readonly RunRecord[];
  /// corpus/case → the case, for showing what was said.
  cases: ReadonlyMap<string, CorpusCase>;
  runDir: string;
  /// How many of the worst translations to print per variant.
  worst?: number;
}

export function renderReport(input: ReportInput): string {
  const { summary, scores } = input;
  const left = new Set(summary.stale ?? []);
  const records = input.records.filter((r) => !left.has(r.key));
  const out: string[] = [];
  const variants = [...new Set(summary.groups.map((g) => g.variant))];
  const pairs = [...new Set(summary.groups.map((g) => g.pair))];
  const judged = summary.judge !== null;

  out.push(`# Translation benchmark`, "");
  out.push(`Run directory: \`${input.runDir}\`. Scored ${summary.scoredAt}.`, "");
  out.push(
    `${variants.length} variant(s), ${new Set(scores.map((s) => `${s.corpus}/${s.caseId}`)).size} recording(s), ` +
      `${records.length} translation(s). Ranges in brackets are 95% bootstrap intervals over recordings.`,
    "",
  );

  out.push("## How far to trust this", "");
  const notes: string[] = [];
  if (!judged) {
    notes.push(
      "No judge was used. The score is chrF++ (overlap with one reference translation), counted as 0 where a pass-or-fail check failed. " +
        "Overlap cannot see a wrong name unless the corpus lists it as a required term, so the more of those a corpus has, the more this is worth.",
    );
  } else if (!summary.calibration || summary.calibration.controls === 0) {
    notes.push(
      `Judge: \`${summary.judge}\`. It was NOT checked on this run` +
        (!summary.calibration
          ? ""
          : (summary.calibration.built ?? 0) > 0
            ? ` (it answered none of the ${summary.calibration.built} control requests)`
            : " (the corpus has no reference translations long enough to build controls from)") +
        "; its scores are unverified.",
    );
  } else {
    const c = summary.calibration;
    const pct = (v: number | null) => (v === null ? "not tested" : `${Math.round(v * 100)}%`);
    const num = (v: number | null) => (v === null ? "n/a" : v.toFixed(0));
    notes.push(
      `Judge: \`${c.judge}\`, checked on ${c.controls} controls built from the references and shown to it without the reference. ` +
        `It gave a human reference ${num(c.reference)} on average (passed ${pct(c.passReference)}), ` +
        `an unrelated sentence ${num(c.unrelated)} (passed ${pct(c.passUnrelated)}), ` +
        `and a reference cut in half ${num(c.truncated)} (passed ${pct(c.passTruncated)}).`,
    );
    if ((c.built ?? c.controls) > c.controls) notes.push(`${c.built - c.controls} of ${c.built} control requests got no answer from the judge; the check rests on the rest.`);
    notes.push(
      c.trusted
        ? "The judge passed all three checks."
        : "**The judge FAILED its checks. Do not rely on the judge columns below.** Use another judge model.",
    );
  }
  if (summary.judgeFailures > 0) notes.push(`The judge gave no verdict on ${summary.judgeFailures} translation(s); they are missing from its columns.`);
  const minCases = Math.min(...summary.groups.filter((g) => g.pair !== "all").map((g) => g.cases));
  if (minCases < 30) {
    notes.push(
      `The smallest language pair has ${minCases} recording(s). Under about 30, expect wide ranges and read "no significant difference" as "not enough data".`,
    );
  }
  if (left.size > 0) {
    notes.push(
      `**${left.size} translation(s) were left out** because the recording they were made from has since been replaced. ` +
        "To put them back, run again with the same --out and the same models, languages and trials.",
    );
  }
  const interrupted = summary.groups.filter((g) => g.pair !== "all").reduce((sum, g) => sum + g.interrupted, 0);
  if (interrupted > 0) {
    notes.push(
      `The server hung up part-way through ${interrupted} session(s). They are scored as they came out. ` +
        "If that was the vendor's bad hour and not the model, replace them: run again with the same --out and `--redo-interrupted`.",
    );
  }
  const trials = Math.max(...records.map((r) => r.trial));
  if (trials < 2) notes.push("One trial per recording. A live model does not repeat itself, and this run cannot show by how much.");
  if (records.some((r) => r.timing && r.timing.realtimeFactor !== 1)) notes.push("Some sessions were not played at real speed; their timing is not scored.");
  notes.push(
    "Text scores read the model's own transcript of its speech, not the audio. The translated audio is saved under " +
      "`audio/` in the run directory: listen to a sample before trusting a ranking.",
  );
  out.push(...notes.map((n) => `- ${n}`), "");

  for (const pair of pairs) {
    const groups = summary.groups.filter((g) => g.pair === pair);
    out.push(`## ${pair === "all" ? "All language pairs" : pair}`, "");
    const computed: Metric[] = ["score", "pass", "chrf", "termRecall", "numbersKept"];
    const quality: Metric[] = judged ? [...computed, "adequacy", "mqm", "fluency"] : computed;
    out.push(
      table(
        ["Variant", "Recordings", ...quality.map((m) => HEADINGS[m]), "Failed", "Silent", "Interrupted"],
        groups.map((g) => [
          g.variant,
          String(g.cases),
          ...quality.map((m) => cell(g, m)),
          String(g.failed),
          String(g.empty),
          String(g.interrupted),
        ]),
      ),
      "",
    );
    const live: Metric[] = ["sourceErrorRate", "firstTextS", "firstAudioS", "avgLagS", "finishLagS", "speechRatio"];
    out.push(table(["Variant", ...live.map((m) => HEADINGS[m])], groups.map((g) => [g.variant, ...live.map((m) => cell(g, m))])), "");
    if (pair === "all" && groups.some((g) => g.failed > 0)) {
      out.push(
        "Each row above averages the languages that variant got through. A variant with failed sessions may be missing its harder language " +
          "for some recordings, which flatters its row; the comparison table below uses only what both variants translated.",
        "",
      );
    }
    const tallied = groups.filter((g) => g.checks);
    const failing = CHECKS.filter((name) => tallied.some((g) => g.checks[name].failed > 0));
    if (failing.length > 0) {
      out.push(
        "Checks failed, of the translations each applied to:",
        "",
        table(
          ["Variant", ...failing.map((name) => CHECK_HEADINGS[name])],
          tallied.map((g) => [g.variant, ...failing.map((name) => `${g.checks[name].failed} of ${g.checks[name].applied}`)]),
        ),
        "",
      );
    }
    if (groups.some((g) => g.empty > 0)) {
      out.push("First audio and the two lags are over sessions that produced speech; silent sessions have none to time and are not in them.", "");
    }
    const spreads = groups.filter((g) => g.trialSpread.adequacy !== null || g.trialSpread.chrf !== null);
    if (spreads.length > 0) {
      out.push(
        "Run-to-run spread (average gap between the best and worst trial of the same recording): " +
          spreads
            .map((g) => {
              const parts = [
                g.trialSpread.adequacy !== null ? `meaning ${g.trialSpread.adequacy.toFixed(1)}` : null,
                g.trialSpread.chrf !== null ? `chrF++ ${g.trialSpread.chrf.toFixed(1)}` : null,
              ].filter(Boolean);
              return `${g.variant}: ${parts.join(", ")}`;
            })
            .join("; ") +
          ".",
        "",
      );
    }
    const comparisons = summary.comparisons.filter((c) => c.pair === pair);
    if (comparisons.length > 0) {
      out.push(
        table(
          ["Metric", "A", "B", "A minus B", "Recordings", "p", "Verdict"],
          comparisons.map((c) => {
            const { delta, low, high, n, p, significant } = c.comparison;
            const verdict = !significant ? "no significant difference" : delta > 0 ? `**${c.a} better**` : `**${c.b} better**`;
            const shown = p === undefined ? "n/a" : p < 0.001 ? "<0.001" : p.toFixed(3);
            return [HEADINGS[c.metric], c.a, c.b, `${delta.toFixed(1)} (${low.toFixed(1)} to ${high.toFixed(1)})`, String(n), shown, verdict];
          }),
        ),
        "",
        "p is from a paired sign-flip test, adjusted (Holm) for the other comparisons in this table. A verdict needs p under 0.05.",
        "",
      );
      const floor = minRecordingsFor(comparisons.length);
      // The floor is for the best-placed row. Only when even the row with the
      // most recordings is under it is the whole table unable to give a verdict.
      const most = Math.max(...comparisons.map((c) => c.comparison.n));
      if (most < floor) {
        out.push(
          `With ${comparisons.length} comparison(s) in this table, no difference of any size can reach that on fewer than ${floor} recordings. ` +
            `This table has at most ${most}: its "no significant difference" means "not enough recordings".`,
          "",
        );
      }
    }
  }

  if (Object.keys(summary.errors).length > 0) {
    out.push("## Errors the judge found", "");
    const categories = [...new Set(Object.values(summary.errors).flatMap((byCategory) => Object.keys(byCategory)))].sort();
    out.push(
      "Counts as critical / major / minor.",
      "",
      table(
        ["Category", ...variants],
        categories.map((category) => [
          category,
          ...variants.map((variant) => {
            const c = summary.errors[variant]?.[category];
            return c ? `${c.critical} / ${c.major} / ${c.minor}` : "0 / 0 / 0";
          }),
        ]),
      ),
      "",
    );
  }

  const worst = input.worst ?? 5;
  const rank: Metric = judged ? "adequacy" : "score";
  const recordByKey = new Map(records.map((r) => [r.key, r]));
  out.push(`## Worst translations, by ${judged ? "meaning" : "score"}`, "");
  for (const variant of variants) {
    const ranked = scores
      .filter((s) => s.variant === variant && s.status === "ok" && metricValue(s, rank) !== null)
      .sort((a, b) => metricValue(a, rank)! - metricValue(b, rank)!)
      .slice(0, worst);
    if (ranked.length === 0) continue;
    out.push(`### ${variant}`, "");
    for (const entry of ranked) {
      const record = recordByKey.get(entry.key);
      const testCase = input.cases.get(`${entry.corpus}/${entry.caseId}`);
      out.push(`**${entry.corpus}/${entry.caseId}**, ${entry.sourceLang}→${entry.target}, trial ${entry.trial}: ${HEADINGS[rank]} ${metricValue(entry, rank)!.toFixed(0)}`, "");
      out.push(`- Said: ${oneLine(testCase?.transcript ?? "")}`);
      out.push(`- Heard: ${oneLine(record?.inputText ?? "")}`);
      const reference = testCase?.references[entry.target];
      if (reference) out.push(`- Reference: ${oneLine(reference)}`);
      out.push(`- Translated: ${oneLine(record?.outputText ?? "")}`);
      const failed = entry.checks ? failedChecks(entry.checks) : [];
      if (failed.length > 0) out.push(`- Failed: ${failed.map((name) => CHECK_HEADINGS[name].toLowerCase()).join(", ")}`);
      if (entry.judge) out.push(`- Judge: ${oneLine(entry.judge.summary)}`);
      for (const error of entry.judge?.errors.filter((e) => e.severity !== "minor").slice(0, 4) ?? []) {
        out.push(`  - ${error.severity} ${error.category}: ${oneLine(error.note)}`);
      }
      out.push("");
    }
  }

  const failures = records.filter((r) => r.status === "failed");
  if (failures.length > 0) {
    out.push("## Sessions that could not run", "");
    for (const failure of failures.slice(0, 30)) out.push(`- ${failure.key}: ${oneLine(failure.error ?? "")}`);
    if (failures.length > 30) out.push(`- and ${failures.length - 30} more`);
    out.push("");
  }
  return out.join("\n");
}
