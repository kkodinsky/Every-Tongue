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
  /// The interval excludes zero.
  significant: boolean;
}

/// Paired bootstrap of A against B: `a[i]` and `b[i]` are the same case. The
/// pairing is what gives it power, because most of the spread in any quality
/// score is between easy and hard recordings, and that cancels in the
/// difference.
export function compare(a: readonly number[], b: readonly number[], seed = 1): Comparison | null {
  if (a.length !== b.length) throw new Error("paired comparison needs the same cases on both sides");
  const diffs = a.map((v, i) => v - b[i]!);
  const interval = bootstrap(diffs, seed);
  if (!interval) return null;
  return {
    delta: interval.mean,
    low: interval.low,
    high: interval.high,
    n: interval.n,
    significant: interval.n > 1 && (interval.low > 0 || interval.high < 0),
  };
}
