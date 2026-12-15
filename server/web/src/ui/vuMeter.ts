import { DBFS_FLOOR, dbfsToFraction, litSegments, rmsToDbfs } from "../lib/audioMath";

/// Input level meter calibrated in dBFS (−80…0), the way a sound engineer
/// reads levels: ten segments, a decaying peak-hold, and a numeric readout.
/// The canvas is passed in (not looked up by id) so it works on any screen.
const PEAK_DECAY_DB_PER_FRAME = 0.4;
const SEGMENTS = 36;
/// The top of the scale is where clipping lives, so the top thresholds
/// warn before they bite: lamp gold below −12 dB, amber −12…−6, red above −6.
/* Ember scale: healthy level is candlelight, hot is amber, clipping is red.
   Same semantics as before — finer 36-segment resolution for hardware read. */
const segDb = (i: number) => DBFS_FLOOR + ((i + 1) / SEGMENTS) * -DBFS_FLOOR;
const segmentColor = (i: number) => {
  const db = segDb(i);
  return db >= -6 ? "#e0654e" : db >= -12 ? "#f0b429" : "#ffc875";
};
const segmentUnlit = (i: number) => {
  const db = segDb(i);
  return db >= -6 ? "#261b18" : db >= -12 ? "#242018" : "#1a1d22";
};

export class VuMeter {
  /// Reports every measured level to whoever is watching. Setup uses it to
  /// answer "is the desk send actually reaching this laptop?" with evidence
  /// instead of with the fact that a device is selected in a dropdown.
  onLevel: ((dbfs: number) => void) | null = null;
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private rafHandle = 0;
  private peakDbfs = DBFS_FLOOR;
  private floorDb: number | null = null;
  private currentStream: MediaStream | null = null;

  /// Show the gate floor on the scale (null = no marker). The meter reads the
  /// PRE-gate signal, so the marker is what makes "signal present but gated"
  /// legible: level left of the marker isn't reaching the engine.
  setFloor(db: number | null): void {
    this.floorDb = db;
  }

  attach(stream: MediaStream, canvas: HTMLCanvasElement): void {
    // Called from every screen update — once a second while live. Re-attaching
    // the same stream to the same canvas rebuilt the source node each time and
    // reset the peak hold, so the white peak line never held anything.
    if (stream === this.currentStream && canvas === this.canvas && this.rafHandle !== 0) return;
    this.detachSource();
    this.currentStream = stream;
    this.canvas = canvas;
    this.context ??= new AudioContext();
    void this.context.resume().catch(() => {});
    this.analyser ??= this.context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.analyser);
    this.peakDbfs = DBFS_FLOOR;
    if (this.rafHandle === 0) this.loop();
  }

  /// No stream to meter — render the empty scale on this canvas.
  ///
  /// Takes the canvas explicitly rather than reusing the attached one: when a
  /// screen mounts with no input yet there has never been an attach, so there
  /// is no stored reference and nothing would be drawn. A blank rectangle
  /// reads as "this widget is broken"; an unlit meter reads as "no signal",
  /// which is the actual state.
  idle(canvas: HTMLCanvasElement): void {
    this.stopLoop();
    this.drawIdle(canvas);
  }

  detach(): void {
    this.stopLoop();
    // Leaving the last frame up made a stopped meter look like a live reading
    // frozen mid-service.
    const canvas = this.canvas;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
    this.canvas = null;
  }

  private stopLoop(): void {
    this.detachSource();
    this.canvas = null;
    if (this.rafHandle !== 0) cancelAnimationFrame(this.rafHandle);
    this.rafHandle = 0;
  }

  private detachSource(): void {
    this.source?.disconnect();
    this.source = null;
    this.currentStream = null;
  }

  private loop = (): void => {
    this.rafHandle = requestAnimationFrame(this.loop);
    const canvas = this.canvas;
    const analyser = this.analyser;
    if (!canvas || !analyser) return;

    // Float samples, not getByteTimeDomainData: 8-bit quantization (steps of
    // 1/128) makes the meter blind below about −53 dBFS, and the gate floor —
    // calibrated against this meter — goes down to −80. The gate's envelope is
    // float-precision; the meter must measure the same thing.
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    let sumSquares = 0;
    for (const sample of samples) sumSquares += sample * sample;
    const dbfs = rmsToDbfs(Math.sqrt(sumSquares / samples.length));
    this.onLevel?.(dbfs);
    this.peakDbfs = Math.max(dbfs, this.peakDbfs - PEAK_DECAY_DB_PER_FRAME);

    this.draw(canvas, dbfs, this.peakDbfs);
  };

  /// Size the backing bitmap to the canvas's real on-screen size ×
  /// devicePixelRatio, so the meter is crisp at any window width (it used to be
  /// a fixed 600×44 bitmap stretched by CSS, which is what made it look
  /// low-res). Returns null while the canvas is hidden or has no layout.
  private prepare(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return null;
    const dpr = window.devicePixelRatio || 1;
    const needW = Math.round(width * dpr);
    const needH = Math.round(height * dpr);
    if (canvas.width !== needW || canvas.height !== needH) {
      canvas.width = needW;
      canvas.height = needH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height, barHeight: Math.min(12, height) };
  }

  /// The empty scale: every segment unlit, no peak, an em dash for the level.
  private drawIdle(canvas: HTMLCanvasElement): void {
    const p = this.prepare(canvas);
    if (!p) return;
    const { ctx, width, height, barHeight } = p;
    const gap = 2;
    const segWidth = (width - gap * (SEGMENTS - 1)) / SEGMENTS;
    for (let i = 0; i < SEGMENTS; i += 1) {
      ctx.fillStyle = segmentUnlit(i);
      ctx.fillRect(i * (segWidth + gap), 0, segWidth, barHeight);
    }
    this.drawFloorMarker(ctx, width, barHeight);
    if (height >= barHeight + 12) {
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = "#8f8c83";
      ctx.textAlign = "right";
      ctx.fillText("no signal", width, height - 1);
      ctx.textAlign = "left";
    }
  }

  /// Gate-floor marker: an amber line over the scale (amber = threshold in
  /// this console's palette; white stays the peak-hold). Drawn on the idle
  /// scale too, so the floor can be set against the preview before a service.
  private drawFloorMarker(ctx: CanvasRenderingContext2D, width: number, barHeight: number): void {
    if (this.floorDb === null) return;
    const x = Math.min(width - 2, width * dbfsToFraction(this.floorDb));
    ctx.fillStyle = "#f0b429";
    ctx.fillRect(x, 0, 2, barHeight);
  }

  private draw(canvas: HTMLCanvasElement, dbfs: number, peak: number): void {
    const p = this.prepare(canvas);
    if (!p) return;
    const { ctx, width, height, barHeight } = p;
    const hasText = height >= barHeight + 12;

    // Segmented, not a smooth bar: discrete blocks are quicker to read at a
    // glance, which is what a sound engineer actually does with this. Unlit
    // segments stay visible (dim, not absent) so the peak position is legible
    // against the full scale rather than floating in a void.
    const lit = litSegments(dbfs, SEGMENTS);
    const gap = 2;
    const segWidth = (width - gap * (SEGMENTS - 1)) / SEGMENTS;
    for (let i = 0; i < SEGMENTS; i += 1) {
      const x = i * (segWidth + gap);
      ctx.fillStyle = i < lit ? segmentColor(i) : segmentUnlit(i);
      ctx.fillRect(x, 0, segWidth, barHeight);
    }

    this.drawFloorMarker(ctx, width, barHeight);

    // Peak-hold line, drawn over the segments.
    const peakX = Math.min(width - 2, width * dbfsToFraction(peak));
    ctx.fillStyle = "#f0efe9";
    ctx.fillRect(peakX, 0, 2, barHeight);

    // Numeric readout, right-aligned under the bar. Gridline labels are gone:
    // the segments themselves are the scale now, and the labels only added
    // noise at this height.
    if (hasText) {
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = dbfs >= -6 ? "#f0b429" : "#a4a198";
      ctx.textAlign = "right";
      const readout = dbfs <= DBFS_FLOOR ? "—" : `${dbfs.toFixed(1)} dBFS`;
      ctx.fillText(readout, width, height - 1);
      ctx.textAlign = "left";
    }
  }
}
