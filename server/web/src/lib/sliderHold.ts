/// Whether a remote slider may be moved to the value the console reports.
///
/// The remote repaints its sliders from every snapshot, and used to skip that
/// only while the slider had FOCUS. On an iPhone or iPad a range input is not
/// focused by touching it, so mid-drag the thumb was snapped back to the
/// console's value twice a second and jumped between the finger and the
/// console (the operator, 2026-10-28). Focus is the wrong question; "is a person
/// holding this, or has the console not heard about it yet?" is the right one.
///
/// So the slider is HELD from the first touch until the console reports the
/// value it was let go at — the command is only sent on release, so the
/// snapshots in between still carry the old value — or until SETTLE_MS passes,
/// so a refused or lost command cannot freeze the slider on a value the
/// console never took.
export const SETTLE_MS = 3000;

export class SliderHold {
  private grabbed = false;
  private awaiting: number | null = null;
  private releasedAtMs = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    /// How close the console's value must be to count as "heard". Volume is a
    /// 0–1 float that round-trips exactly; the gate is whole dB. A small slack
    /// keeps either from waiting out the timeout over float noise.
    private readonly tolerance = 1e-6,
  ) {}

  grab(): void {
    this.grabbed = true;
  }

  /// The person let go at `value`, which has just been sent to the console.
  release(value: number): void {
    this.grabbed = false;
    this.awaiting = value;
    this.releasedAtMs = this.now();
  }

  /// The touch ended without a value change (a tap on the thumb, a cancelled
  /// gesture): nothing was sent, so there is nothing to wait for.
  cancel(): void {
    this.grabbed = false;
  }

  /// May a snapshot carrying `reported` move the slider?
  shouldApply(reported: number): boolean {
    if (this.grabbed) return false;
    if (this.awaiting === null) return true;
    if (
      Math.abs(reported - this.awaiting) <= this.tolerance ||
      this.now() - this.releasedAtMs >= SETTLE_MS
    ) {
      this.awaiting = null;
      return true;
    }
    return false;
  }
}
