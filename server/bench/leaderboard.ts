/// A leaderboard: every system that was run on the same recordings, ranked,
/// one table per language pair.
///
/// Built from run directories that have already been scored. Nothing is run
/// and nothing is judged here, so it can be rebuilt whenever a system is added.
///
/// What it borrows from the evaluation campaigns that have done this longest
/// (WMT, IWSLT), and why:
///
///  - The ranking number is computed, not opined. A learned metric or an LLM
///    judge as the arbiter can be trained against, and has been; here the
///    judge, when there is one, is a column beside the ranking.
///  - A rank is a range. Two systems the recordings cannot tell apart share
///    their places, instead of being split by a difference inside the noise.
///  - Scores are only set side by side when the same recordings, the same
///    references and the same version of the scoring produced them.
///  - A language a system does not offer is shown as not offered, and there is
///    no overall table unless every system covers every pair.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRecords } from "./run";
import { comparisonsFor, readScores, summarize, type GroupSummary, type Metric, type PairwiseSummary, type Summary } from "./score";
import { minRecordingsFor, type Interval } from "./stats";
import type { RecordScore, RunRecord } from "./types";
import { BENCH_VERSION } from "./version";

/// What the ranking is decided on. See metricValue in score.ts.
export const RANKED_ON: Metric = "score";

interface VariantMeta {
  variant: string;
  system: string;
  unsupported: string[];
  usdPerHour: number | null;
  caveats: string[];
}

export interface BoardRow {
  variant: string;
  system: string;
  /// Best and worst place this system could hold given what the recordings
  /// can and cannot tell apart. 1 is first.
  rankLow: number;
  rankHigh: number;
  recordings: number;
  score: Interval | null;
  pass: Interval | null;
  chrf: Interval | null;
  numbersKept: Interval | null;
  termRecall: Interval | null;
  hearingError: Interval | null;
  firstTextS: Interval | null;
  avgLagS: Interval | null;
  /// The judge's meaning score. Advisory: never part of the rank.
  adequacy: Interval | null;
  translations: number;
  failed: number;
  silent: number;
  interrupted: number;
  usdPerHour: number | null;
}

export interface BoardTable {
  /// "et→en", or "all".
  pair: string;
  rows: BoardRow[];
  /// Systems that do not offer this pair.
  notOffered: string[];
  /// Systems that offer it and were not run on it.
  notRun: string[];
  /// Recordings left out because not every system in the table was run on
  /// them. A table only ever shows systems on the same recordings.
  leftOut: number;
  /// Systems that were each run on this pair, with no recording in common.
  /// The table is then empty: there is nothing to compare them on.
  disjoint: string[];
  /// Set when the systems were not given the same number of trials.
  trials: Record<string, number> | null;
  /// The head-to-head results the ranks were worked out from.
  comparisons: PairwiseSummary[];
}

export interface Leaderboard {
  version: string;
  builtAt: string;
  runs: string[];
  corpora: Summary["corpora"];
  /// The judge behind the Meaning column, when every run used the same one and
  /// it passed its checks. Null hides the column.
  judge: string | null;
  tables: BoardTable[];
  /// Why there is no table across all languages, when there is not one.
  noOverall: string | null;
  caveats: { variant: string; text: string }[];
}

interface LoadedRun {
  dir: string;
  summary: Summary;
  scores: RecordScore[];
  records: RunRecord[];
  variants: VariantMeta[];
}

export function loadRun(dir: string): LoadedRun {
  const summaryPath = join(dir, "summary.json");
  if (!existsSync(summaryPath)) throw new Error(`${dir} has not been scored yet: npm run bench -- score ${dir}`);
  const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as Summary;
  const stale = new Set(summary.stale ?? []);
  const manifestPath = join(dir, "run.json");
  const manifest = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, "utf8")) as { invocations?: { variants?: Record<string, unknown>[] }[] })
    : {};
  // Later invocations win: the same variant run again describes itself again.
  const variants = new Map<string, VariantMeta>();
  for (const invocation of manifest.invocations ?? []) {
    for (const entry of invocation.variants ?? []) {
      const variant = String(entry.variant ?? "");
      if (!variant) continue;
      const earlier = variants.get(variant);
      const list = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
      variants.set(variant, {
        variant,
        system: typeof entry.system === "string" ? entry.system : typeof entry.engine === "string" ? entry.engine : "unknown",
        unsupported: [...new Set([...(earlier?.unsupported ?? []), ...list(entry.unsupported)])],
        usdPerHour: typeof entry.usdPerHour === "number" ? entry.usdPerHour : (earlier?.usdPerHour ?? null),
        caveats: list(entry.caveats),
      });
    }
  }
  return {
    dir,
    summary,
    scores: readScores(dir),
    records: readRecords(dir).filter((r) => !stale.has(r.key)),
    variants: [...variants.values()],
  };
}

export function buildLeaderboard(given: readonly LoadedRun[]): Leaderboard {
  // The same directory named twice is one run.
  const same = (dir: string) => resolve(dir);
  const runs = given.filter((run, i) => given.findIndex((other) => same(other.dir) === same(run.dir)) === i);
  if (runs.length === 0) throw new Error("a leaderboard needs at least one scored run directory");

  for (const run of runs) {
    if (run.summary.version !== BENCH_VERSION) {
      throw new Error(
        `${run.dir} was scored by version ${run.summary.version ?? "1"} of the benchmark and this is ${BENCH_VERSION}. ` +
          `Scores from different versions do not mean the same thing. Score it again (free): npm run bench -- score ${run.dir}`,
      );
    }
  }
  const corpora = new Map<string, Summary["corpora"][number]>();
  for (const run of runs) {
    for (const corpus of run.summary.corpora ?? []) {
      const seen = corpora.get(corpus.name);
      if (seen && seen.hash !== corpus.hash) {
        throw new Error(
          `the corpus "${corpus.name}" is not the same in every run (${seen.hash} and ${corpus.hash}): ` +
            `its recordings, transcripts or references changed in between. Score the runs again against the corpus as it is now, ` +
            `and rerun any whose recordings changed.`,
        );
      }
      corpora.set(corpus.name, corpus);
    }
  }

  // One system, one directory. Stitching a system's translations together
  // from two runs would mix trials and settings that nothing here can check.
  const home = new Map<string, string>();
  const meta = new Map<string, VariantMeta>();
  for (const run of runs) {
    for (const variant of new Set(run.scores.map((s) => s.variant))) {
      const other = home.get(variant);
      if (other && other !== run.dir) {
        throw new Error(`${variant} is in both ${other} and ${run.dir}. Give the leaderboard one run directory per system, or run them into the same one.`);
      }
      home.set(variant, run.dir);
    }
    for (const variant of run.variants) if (home.get(variant.variant) === run.dir) meta.set(variant.variant, variant);
  }
  const scores = runs.flatMap((run) => run.scores);
  const records = runs.flatMap((run) => run.records);
  if (scores.length === 0) throw new Error("the run directories hold no scores");

  const judges = new Set(runs.map((run) => run.summary.judge));
  const trusted = runs.every((run) => run.summary.calibration?.trusted === true);
  const judge = judges.size === 1 && trusted ? [...judges][0]! : null;

  const variants = [...new Set(scores.map((s) => s.variant))].sort();
  const pairOf = (s: RecordScore) => `${s.sourceLang}→${s.target}`;
  const pairs = [...new Set(scores.map(pairOf))].sort();
  const ran = (variant: string, pair: string) => scores.some((s) => s.variant === variant && pairOf(s) === pair);
  const item = (s: RecordScore) => `${s.corpus}/${s.caseId}|${s.target}`;

  /// The translations of one pair that every system in it was run on.
  const shared = (pair: string): { kept: RecordScore[]; leftOut: number; present: string[] } => {
    const inPair = scores.filter((s) => pairOf(s) === pair);
    const present = [...new Set(inPair.map((s) => s.variant))];
    const attempted = present.map((variant) => new Set(inPair.filter((s) => s.variant === variant).map(item)));
    const everyone = new Set([...(attempted[0] ?? [])].filter((id) => attempted.every((set) => set.has(id))));
    const all = new Set(inPair.map(item));
    return { kept: inPair.filter((s) => everyone.has(item(s))), leftOut: all.size - everyone.size, present };
  };

  const table = (pair: string, kept: readonly RecordScore[], leftOut: number, ranHere: readonly string[]): BoardTable => {
    const keys = new Set(kept.map((s) => s.key));
    const summary = summarize(kept, { judge, calibration: null, judgeFailures: 0 }, records.filter((r) => keys.has(r.key)));
    const groups = summary.groups.filter((g) => g.pair === pair);
    const present = groups.map((g) => g.variant);
    const comparisons = comparisonsFor(kept, present, [RANKED_ON], pair);
    const rows = groups.map((group) => row(group, present, comparisons, meta.get(group.variant)));
    rows.sort((a, b) => a.rankLow - b.rankLow || (b.score?.mean ?? -1) - (a.score?.mean ?? -1) || a.variant.localeCompare(b.variant));
    const disjoint = kept.length === 0 ? [...ranHere].sort() : [];
    const absent = variants.filter((v) => !present.includes(v) && !disjoint.includes(v));
    const notOffered = absent.filter((v) => pair !== "all" && (meta.get(v)?.unsupported ?? []).includes(pair));
    const trials = Object.fromEntries(present.map((v) => [v, Math.max(...kept.filter((s) => s.variant === v).map((s) => s.trial))]));
    return {
      pair,
      rows,
      notOffered,
      notRun: absent.filter((v) => !notOffered.includes(v)),
      comparisons,
      leftOut,
      disjoint,
      trials: new Set(Object.values(trials)).size > 1 ? trials : null,
    };
  };

  const perPair = pairs.map((pair) => ({ pair, ...shared(pair) }));
  const tables = perPair.map(({ pair, kept, leftOut, present }) => table(pair, kept, leftOut, present));
  let noOverall: string | null = null;
  if (pairs.length > 1) {
    const partial = variants.filter((v) => pairs.some((pair) => !ran(v, pair)));
    if (perPair.some((p) => p.kept.length === 0)) {
      noOverall = "There is no table across all languages: in at least one pair the systems share no recording.";
    } else if (partial.length === 0) {
      tables.push(table("all", perPair.flatMap((p) => p.kept), perPair.reduce((sum, p) => sum + p.leftOut, 0), variants));
    } else {
      noOverall =
        `There is no table across all languages: ${partial.join(", ")} ${partial.length === 1 ? "was" : "were"} not run on every pair, ` +
        `and an average over different languages would compare different tests.`;
    }
  }

  return {
    version: BENCH_VERSION,
    builtAt: new Date().toISOString(),
    runs: runs.map((run) => run.dir),
    corpora: [...corpora.values()].sort((a, b) => a.name.localeCompare(b.name)),
    judge,
    tables,
    noOverall,
    caveats: variants.flatMap((v) => (meta.get(v)?.caveats ?? []).map((text) => ({ variant: v, text }))),
  };
}

function row(group: GroupSummary, present: readonly string[], comparisons: readonly PairwiseSummary[], meta: VariantMeta | undefined): BoardRow {
  // A place is lost to every system that is significantly better and kept from
  // every system that is significantly worse. Everything else is a tie the
  // recordings cannot break.
  let better = 0;
  let worse = 0;
  for (const c of comparisons) {
    if (!c.comparison.significant || (c.a !== group.variant && c.b !== group.variant)) continue;
    const ownDelta = c.a === group.variant ? c.comparison.delta : -c.comparison.delta;
    if (ownDelta > 0) worse += 1;
    else better += 1;
  }
  return {
    variant: group.variant,
    system: meta?.system ?? "unknown",
    rankLow: 1 + better,
    rankHigh: present.length - worse,
    recordings: group.cases,
    score: group.metrics.score,
    pass: group.metrics.pass,
    chrf: group.metrics.chrf,
    numbersKept: group.metrics.numbersKept,
    termRecall: group.metrics.termRecall,
    hearingError: group.metrics.sourceErrorRate,
    firstTextS: group.metrics.firstTextS,
    avgLagS: group.metrics.avgLagS,
    adequacy: group.metrics.adequacy,
    translations: group.records,
    failed: group.failed,
    silent: group.empty,
    interrupted: group.interrupted,
    usdPerHour: meta?.usdPerHour ?? null,
  };
}

const range = (value: Interval | null, digits = 1, scale = 1, unit = ""): string => {
  if (!value) return "n/a";
  const f = (v: number) => (v * scale).toFixed(digits);
  return value.n > 1 ? `${f(value.mean)}${unit} (${f(value.low)} to ${f(value.high)})` : `${f(value.mean)}${unit}`;
};
const plain = (value: Interval | null, digits = 1, scale = 1, unit = ""): string => (value ? `${(value.mean * scale).toFixed(digits)}${unit}` : "n/a");

export function renderLeaderboard(board: Leaderboard): string {
  const out: string[] = [];
  out.push("# Live translation leaderboard", "");
  out.push(
    `Benchmark version ${board.version}. Built ${board.builtAt.slice(0, 10)} from ${board.runs.length} run(s). ` +
      `Test set: ${board.corpora.map((c) => `${c.name} (${c.cases} recordings, ${c.hash})`).join(", ") || "not recorded"}.`,
    "",
  );
  out.push(
    "**Score** is chrF++ against a human reference translation, 0 to 100, counted as 0 for any translation that failed a check: " +
      "said nothing, answered in the wrong language, repeated the speaker instead of translating, got stuck in a loop, dropped or added " +
      "about half of what was said, missed a required term or used a forbidden one. Every part of it is computed; no model's opinion is in it.",
    "",
    "**Rank** is a range. A system holds every place it cannot be told apart from on these recordings " +
      "(paired sign-flip test on the score, p under 0.05 after adjusting for the number of comparisons). Ranges in brackets are 95% intervals.",
    "",
  );

  for (const table of board.tables) {
    out.push(`## ${table.pair === "all" ? "All language pairs" : table.pair}`, "");
    if (table.disjoint.length > 0) {
      out.push(
        `${table.disjoint.join(", ")} were each run on this pair, and there is no recording that all of them were run on, so there is nothing to rank them on. ` +
          "Build the leaderboard without the one that was run on different recordings, or run it on the same ones.",
        "",
      );
      if (table.notOffered.length > 0) out.push(`Not offered for this pair: ${table.notOffered.join(", ")}.`, "");
      if (table.notRun.length > 0) out.push(`Not run on this pair: ${table.notRun.join(", ")}.`, "");
      continue;
    }
    const withJudge = board.judge !== null && table.rows.some((r) => r.adequacy);
    const withTerms = table.rows.some((r) => r.termRecall);
    const withNumbers = table.rows.some((r) => r.numbersKept);
    const headers = [
      "Rank", "Model", "Recordings", "Score", "Checks passed", "chrF++",
      ...(withTerms ? ["Terms kept"] : []),
      ...(withNumbers ? ["Numbers kept"] : []),
      "Misheard", "Delay (s)", "Lost", "$ / hour",
      ...(withJudge ? ["Meaning (judge)"] : []),
    ];
    const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
    out.push(line(headers), line(headers.map(() => "---")));
    for (const r of table.rows) {
      const lost = r.failed + r.silent;
      out.push(
        line([
          r.rankLow === r.rankHigh ? String(r.rankLow) : `${r.rankLow}–${r.rankHigh}`,
          r.variant,
          String(r.recordings),
          range(r.score),
          plain(r.pass, 0, 1, "%"),
          plain(r.chrf),
          ...(withTerms ? [plain(r.termRecall, 0, 100, "%")] : []),
          ...(withNumbers ? [plain(r.numbersKept, 0, 1, "%")] : []),
          plain(r.hearingError, 1, 100, "%"),
          plain(r.avgLagS, 1),
          `${lost} of ${r.translations}`,
          r.usdPerHour === null ? "n/a" : `$${r.usdPerHour.toFixed(2)}`,
          ...(withJudge ? [plain(r.adequacy, 0)] : []),
        ]),
      );
    }
    out.push("");
    const recordings = Math.max(0, ...table.rows.map((r) => r.recordings));
    const floor = minRecordingsFor(table.comparisons.length);
    if (table.rows.length > 1 && recordings < floor) {
      out.push(`With ${recordings} recording(s), no difference of any size can be shown between ${table.rows.length} systems (it takes ${floor}). Every rank here is a tie.`, "");
    } else if (table.rows.length > 1 && recordings < 30) {
      out.push(`${recordings} recordings is a small test. Expect wide ranges and shared ranks.`, "");
    }
    if (table.leftOut > 0) {
      out.push(
        table.pair === "all"
          ? `${table.leftOut} recording-and-language combination(s) that not every system was run on are left out of this table, so that all of them are scored on the same ones.`
          : `${table.leftOut} recording(s) that not every system here was run on are left out of this table, so that all of them are scored on the same ones.`,
        "",
      );
    }
    if (table.trials) {
      out.push(`The systems were not given the same number of trials (${Object.entries(table.trials).map(([v, n]) => `${v}: ${n}`).join(", ")}). Each recording's trials are averaged first, so the comparison holds; the ranges are tighter for the ones with more.`, "");
    }
    if (table.notOffered.length > 0) out.push(`Not offered for this pair: ${table.notOffered.join(", ")}.`, "");
    if (table.notRun.length > 0) out.push(`Not run on this pair: ${table.notRun.join(", ")}.`, "");
  }
  if (board.noOverall) out.push(board.noOverall, "");

  out.push("## Reading the columns", "");
  out.push(
    "- **Checks passed**: share of translations that met every pass-or-fail check.",
    "- **chrF++**: overlap with the reference, before any check is applied.",
    "- **Terms kept / Numbers kept**: share of translations with every required term, and with every number the reference writes in digits. " +
      "Numbers are not part of the score: a model that says a number in words is not wrong.",
    "- **Misheard**: word error rate of the system's own transcript of the speaker. Lower is better.",
    "- **Delay**: how far behind the speaker the translated text runs on average, measured from this machine over the public API. " +
      "It includes the network, so compare it within a leaderboard, not with a vendor's figure.",
    "- **Lost**: translations that never arrived, either because the session could not run after retries or because it ran and said nothing. " +
      "Silent ones score 0; sessions that could not run are left out of the score and counted here.",
    "- **$ / hour**: list price for an hour of speech into one language, as estimated when the run was made.",
  );
  if (board.judge) out.push(`- **Meaning (judge)**: ${board.judge}'s 0 to 100 rating of how much meaning arrived. Shown for interest; it does not affect the rank.`);
  out.push("");
  if (board.caveats.length > 0) {
    out.push("## Not like for like", "");
    for (const c of board.caveats) out.push(`- ${c.variant}: ${c.text}`);
    out.push("");
  }
  return out.join("\n");
}
