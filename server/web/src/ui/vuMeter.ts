import { DBFS_FLOOR, dbfsToFraction, litSegments, rmsToDbfs } from "../lib/audioMath";

/// Input level meter calibrated in dBFS (−80…0), the way a sound engineer
/// reads levels: ten segments, a decaying peak-hold, and a numeric readout.
/// The canvas is passed in (not looked up by id) so it works on any screen.
const PEAK_DECAY_DB_PER_FRAME = 0.4;
const SEGMENTS = 10;
/// The top of the scale is where clipping lives, so the last four segments
/// warn before they bite: six green, two amber, two red.
const segmentColor = (i: number) => (i >= 8 ? "#e5484d" : i >= 6 ? "#f0b429" : "#35d07f");
const segmentUnlit = (i: number) => (i >= 8 ? "#2e1a17" : i >= 6 ? "#2e2a17" : "#1a2b21");

export class VuMeter {
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private rafHandle = 0;
  private peakDbfs = DBFS_FLOOR;

  attach(stream: MediaStream, canvas: HTMLCanvasElement): void {
    this.detachSource();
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
  }

  private loop = (): void => {
    this.rafHandle = requestAnimationFrame(this.loop);
    const canvas = this.canvas;
    const analyser = this.analyser;
    if (!canvas || !analyser) return;

    const samples = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(samples);
    let sumSquares = 0;
    for (const sample of samples) {
      const centered = (sample - 128) / 128;
      sumSquares += centered * centered;
    }
    const dbfs = rmsToDbfs(Math.sqrt(sumSquares / samples.length));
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
    if (height >= barHeight + 12) {
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = "#5a636b";
      ctx.textAlign = "right";
      ctx.fillText("no signal", width, height - 1);
      ctx.textAlign = "left";
    }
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

    // Peak-hold line, drawn over the segments.
    const peakX = Math.min(width - 2, width * dbfsToFraction(peak));
    ctx.fillStyle = "#e6ebf0";
    ctx.fillRect(peakX, 0, 2, barHeight);

    // Numeric readout, right-aligned under the bar. Gridline labels are gone:
    // the segments themselves are the scale now, and the labels only added
    // noise at this height.
    if (hasText) {
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = dbfs >= -6 ? "#f0b429" : "#7d8790";
      ctx.textAlign = "right";
      const readout = dbfs <= DBFS_FLOOR ? "—" : `${dbfs.toFixed(1)} dBFS`;
      ctx.fillText(readout, width, height - 1);
      ctx.textAlign = "left";
    }
  }
}
