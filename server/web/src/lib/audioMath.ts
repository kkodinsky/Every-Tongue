/// Audio level math for the input meter. Sound engineers read levels in dBFS
/// (decibels relative to full scale, 0 = clipping), not an abstract bar, so
/// the meter is calibrated -80…0 dBFS at their request.

/// Display floor: quieter than this reads as "no signal" on the meter.
export const DBFS_FLOOR = -80;

/// Convert a linear RMS amplitude (0…1) to dBFS, floored so silence is a
/// finite number the meter can draw rather than -Infinity.
export function rmsToDbfs(rms: number): number {
  if (rms <= 0) return DBFS_FLOOR;
  return Math.max(DBFS_FLOOR, 20 * Math.log10(rms));
}

/// Position of a dBFS value on the -80…0 meter as a 0…1 fraction, clamped.
export function dbfsToFraction(dbfs: number, floor: number = DBFS_FLOOR): number {
  const fraction = (dbfs - floor) / (0 - floor);
  return Math.max(0, Math.min(1, fraction));
}
