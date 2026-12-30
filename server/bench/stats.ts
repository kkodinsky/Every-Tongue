/// Uncertainty for the report: how far a mean could move if the benchmark had
/// drawn different recordings, and whether a gap between two models is larger
/// than that.
///
/// The unit that is resampled is the CASE, never the single translation. Trials
/// of one case are the same recording heard again; treating them as independent
/// samples would shrink every interval and make noise look like a finding.

/// Small seeded generator (mulberry32). Seeded so a report can be regenerated
/// to the same digits.
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function percentile(sorted: readonly number[], p: number): number {
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

export interface Interval {
  mean: number;
  low: number;
  high: number;
  n: number;
}

const ITERATIONS = 2000;

/// Mean with a 95% percentile-bootstrap interval. With one value there is no
/// interval to give, and the bounds say so by equalling the mean.
export function bootstrap(values: readonly number[], seed = 1): Interval | null {
  const n = values.length;
  if (n === 0) return null;
  const m = mean(values);
  if (n === 1) return { mean: m, low: m, high: m, n };
  const random = rng(seed);
  const means = new Array<number>(ITERATIONS);
  for (let i = 0; i < ITERATIONS; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += values[Math.floor(random() * n)]!;
    means[i] = sum / n;
  }
  means.sort((a, b) => a - b);
  return { mean: m, low: percentile(means, 0.025), high: percentile(means, 0.975), n };
}

export interface Comparison {
  /// mean(a) − mean(b) over the cases both translated.
  delta: number;
  low: number;
  high: number;
  n: number;
  /// Probability of a gap at least this large if the two were the same, from
  /// a sign-flip test. Adjusted for the other comparisons made beside it once
  /// `holm` has been applied.
  p: number;
  /// p < 0.05.
  significant: boolean;
}

export const ALPHA = 0.05;

/// Two-sided sign-flip (paired permutation) test on the mean difference.
///
/// If two variants are the same, each recording's difference is as likely to
/// have come out with the opposite sign. So flip signs at random and count how
/// often the mean lands at least as far from zero as it really did. Unlike
/// reading significance off a bootstrap interval, this holds its 5% error rate
/// at any sample size: with three recordings a bootstrap calls every
/// same-signed trio significant, which is one time in four on pure noise,
/// while this cannot reach 0.05 below six recordings and says so.
///
/// Exact (every sign pattern) up to 14 recordings, sampled above that.
export function signFlipP(diffs: readonly number[], seed = 1): number {
  const n = diffs.length;
  if (n === 0) return 1;
  const observed = Math.abs(diffs.reduce((sum, d) => sum + d, 0));
  // Sums that tie the observed one count as at least as extreme; the margin
  // keeps floating-point noise from deciding which side a tie falls on.
  const bar = observed - 1e-9 * Math.max(1, observed);
  if (n <= 14) {
    const patterns = 1 << n;
    let extreme = 0;
    for (let mask = 0; mask < patterns; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += mask & (1 << i) ? -diffs[i]! : diffs[i]!;
      if (Math.abs(sum) >= bar) extreme += 1;
    }
    return extreme / patterns;
  }
  const random = rng(seed);
  const draws = 10000;
  let extreme = 0;
  for (let k = 0; k < draws; k++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += random() < 0.5 ? -diffs[i]! : diffs[i]!;
    if (Math.abs(sum) >= bar) extreme += 1;
  }
  return (extreme + 1) / (draws + 1);
}

/// The fewest recordings at which a sign-flip test can reach significance when
/// `family` comparisons are adjusted together. The smallest p it can give is
/// 2 / 2^n (every difference the same sign), times the family. One comparison
/// needs 6 recordings, three need 7, nine need 9.
export function minRecordingsFor(family: number): number {
  let n = 1;
  while ((Math.max(1, family) * 2) / 2 ** n >= ALPHA) n += 1;
  return n;
}

/// Holm's correction: p-values adjusted for having been tested together, in
/// the order given. Testing three metrics for each pair of models and calling
/// any hit a finding is three chances at a false one; this takes them back.
export function holm(pValues: readonly number[]): number[] {
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(pValues.length).fill(1);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, p * (pValues.length - rank)));
    adjusted[i] = running;
  });
  return adjusted;
}

/// A against B, paired: `a[i]` and `b[i]` are the same case. The pairing is
/// what gives it power, because most of the spread in any quality score is
/// between easy and hard recordings, and that cancels in the difference. The
/// interval is a bootstrap, for showing the size of the gap; whether the gap is
/// real is decided by the sign-flip test, not by the interval.
export function compare(a: readonly number[], b: readonly number[], seed = 1): Comparison | null {
  if (a.length !== b.length) throw new Error("paired comparison needs the same cases on both sides");
  const diffs = a.map((v, i) => v - b[i]!);
  const interval = bootstrap(diffs, seed);
  if (!interval) return null;
  const p = signFlipP(diffs, seed);
  return { delta: interval.mean, low: interval.low, high: interval.high, n: interval.n, p, significant: p < ALPHA };
}
