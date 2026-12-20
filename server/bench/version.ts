/// The version of the benchmark itself: the metrics, the checks and how a
/// leaderboard is put together. Written into every run and every scoring.
///
/// Two scores are comparable only if the same version produced them. Bump the
/// first number when a change makes old scores mean something else (a metric
/// redefined, a check added to the gate), the second when something is added
/// beside what was there. Scoring is free and reads the records on disk, so
/// after a bump the old runs are rescored, not rerun.
export const BENCH_VERSION = "2.0";
