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

/// How many meter segments are lit at this level. The meter is segmented
/// rather than a smooth bar because discrete blocks are quicker to read at a
/// glance across a dim booth — which is the whole job of an input meter.
export function litSegments(dbfs: number, segments: number): number {
  const lit = Math.round(dbfsToFraction(dbfs) * segments);
  return Math.max(0, Math.min(lit, segments));
}

/// The output fader's travel, in dB below unity. A linear 0…1 gain put
/// halfway at only −6 dB, so the fader felt like "muted or full" with nothing
/// usable between; mapping its travel across −40…0 dB makes every part of it
/// do something an engineer can hear.
export const FADER_FLOOR_DB = -40;

/// Fixed trim on what the house hears. The engine's voice arrives mixed hot —
/// the sound desk measured it about 10 dB above what a line input wants — so
/// the hardware path sits this far down at full fader. Phones are not trimmed:
/// their own volume keys are the control there, and a quieter stream on a phone
/// speaker is just a worse stream.
export const HOUSE_TRIM_DB = -10;

/// dB → linear gain.
export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/// Fader position (0…1, as stored and as the sliders send it) → linear gain.
/// 0 is silence, not −40 dB, so the bottom of the fader still mutes.
export function faderToGain(position: number): number {
  const p = Math.max(0, Math.min(position, 1));
  if (p === 0) return 0;
  return dbToGain(FADER_FLOOR_DB * (1 - p));
}
