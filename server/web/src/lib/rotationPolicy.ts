/// Decides when to roll a translation session to a fresh one before OpenAI's
/// ~60-minute hard cap (a service runs 90+ min). Rotation is graceful: after
/// the soft limit, wait for a quiet gap (no transcript activity) so the swap
/// lands in silence; if no gap comes by the hard limit, rotate anyway.
/// Port of Sources/Translation/RotationPolicy.swift.
export interface RotationPolicy {
  /** Start looking for a quiet moment once the session is this old (seconds). */
  softLimitS: number;
  /** Rotate unconditionally once the session reaches this age, quiet or not. */
  hardLimitS: number;
  /** A pause of at least this long with no transcript counts as "quiet". */
  quietGapS: number;
}

export const defaultRotationPolicy: RotationPolicy = {
  softLimitS: 50 * 60,
  hardLimitS: 58 * 60,
  quietGapS: 1.5,
};

export function shouldRotate(
  policy: RotationPolicy,
  sessionAgeS: number,
  sinceLastActivityS: number,
): boolean {
  if (sessionAgeS < policy.softLimitS) return false;
  if (sessionAgeS >= policy.hardLimitS) return true;
  return sinceLastActivityS >= policy.quietGapS;
}
