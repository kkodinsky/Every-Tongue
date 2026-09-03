/// The one promise-with-a-deadline helper, so every "wait for this, but not
/// forever" in the console reads the same way and fails the same way.
///
/// Resolves with the work's value, or with `fallback` once `ms` have passed
/// without one. A REJECTION PROPAGATES: a feed whose tap threw, a query that
/// failed, is news the caller decides what to do with — three earlier copies
/// of this helper disagreed on that point, and the one that swallowed errors
/// turned a thrown listener tap into "no feed" with no line anywhere.
export function withinMs<T, F>(work: PromiseLike<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise<T | F>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}
