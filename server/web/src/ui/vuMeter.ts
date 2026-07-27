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

  detach(): void {
    this.detachSource();
    // Wipe the canvas: leaving the last frame up made a stopped meter look
    // like a live reading frozen mid-service.
    const canvas = this.canvas;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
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

  private draw(canvas: HTMLCanvasElement, dbfs: number, peak: number): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Draw at the canvas's real on-screen size × devicePixelRatio, so the bar
    // is crisp at any window width (the bitmap used to be a fixed 600×44
    // stretched by CSS, which is what made it look low-res). Skip while hidden.
    const cssWidth = canvas.clientWidth;
    const cssHeight = canvas.clientHeight;
    if (cssWidth === 0 || cssHeight === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const needW = Math.round(cssWidth * dpr);
    const needH = Math.round(cssHeight * dpr);
    if (canvas.width !== needW || canvas.height !== needH) {
      canvas.width = needW;
      canvas.height = needH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const width = cssWidth;
    const height = cssHeight;
    const barHeight = Math.min(12, height);
    const hasText = height >= barHeight + 12;
    ctx.clearRect(0, 0, width, height);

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
