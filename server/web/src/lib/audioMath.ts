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

/// The fader position as dB below unity, or null for muted.
export function faderToDb(position: number): number | null {
  const p = Math.max(0, Math.min(position, 1));
  return p === 0 ? null : FADER_FLOOR_DB * (1 - p);
}

/// How the fader reads to an engineer: "muted", "0 dB", "−20 dB". Fader
/// position only; the house output also carries HOUSE_TRIM_DB.
export function faderLabel(position: number): string {
  const db = faderToDb(position);
  if (db === null) return "muted";
  const rounded = Math.round(db);
  return rounded === 0 ? "0 dB" : `\u2212${Math.abs(rounded)} dB`;
}

/// The bottom of the fader's travel that still makes sound. A saved linear
/// volume quieter than the dB fader can reach lands here, not on mute: a
/// church that had the output turned right down still had it ON.
export const FADER_MIN_AUDIBLE = 0.05;

/// A volume saved under the old LINEAR fader (gain 0…1) → the dB fader
/// position that plays at the same gain, so an upgrade does not move anyone's
/// level. 0 stays muted.
export function linearVolumeToFader(gain: number): number {
  if (!(gain > 0)) return 0;
  const position = 1 + (20 * Math.log10(Math.min(gain, 1))) / -FADER_FLOOR_DB;
  return Math.max(FADER_MIN_AUDIBLE, Math.min(position, 1));
}

/// The inverse, for a console still on the old build reading a synced value:
/// the linear gain the dB fader position plays at.
export function faderToLinearVolume(position: number): number {
  return faderToGain(position);
}

/// Notices an audio clock that has stopped advancing.
///
/// Translated audio is butt-joined on a cursor that only ever moves forward.
/// If the output clock stops — the context suspends when a USB interface is
/// pulled, or the browser parks it — the cursor keeps running away from it for
/// as long as audio arrives, and when the clock comes back the whole pile
/// plays: a translation minutes behind the speaker, with no way to catch up
/// short of ending the session (2026-11-11 review). So while the clock is
/// stopped, chunks are dropped instead of queued.
///
/// "Stopped" is judged on evidence, never on how far ahead the queue is: a
/// running clock with a long queue is the translator delivering a passage
/// faster than real time, and dropping any of that would put holes in a
/// sentence. A context that reports itself suspended is one kind of evidence;
/// this is the other — the clock reading the same value across two seconds of
/// wall time, which a running context never does.
export class ClockWatch {
  private clockS = -1;
  private sinceMs = 0;

  /// Feed it the audio clock and the wall clock each time a chunk arrives.
  /// True once the audio clock has not moved for `afterMs` of wall time.
  stalled(clockS: number, wallMs: number, afterMs: number = CLOCK_STALL_MS): boolean {
    if (clockS !== this.clockS) {
      this.clockS = clockS;
      this.sinceMs = wallMs;
      return false;
    }
    return wallMs - this.sinceMs >= afterMs;
  }
}

/// How long an unmoving audio clock is tolerated before it counts as stopped.
/// Chunks arrive several times a second and a running clock advances between
/// any two of them, so two seconds cannot be a healthy device.
export const CLOCK_STALL_MS = 2000;
