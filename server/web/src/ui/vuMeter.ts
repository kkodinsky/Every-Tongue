import { DBFS_FLOOR, dbfsToFraction, rmsToDbfs } from "../lib/audioMath";

/// Input level meter calibrated in dBFS (−80…0), the way a sound engineer
/// reads levels, with gridlines, a decaying peak-hold, and a numeric readout.
/// The canvas is passed in (not looked up by id) so it works on any screen.
const GRID_DB = [-60, -40, -20, -6, 0];
const PEAK_DECAY_DB_PER_FRAME = 0.4;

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
    const barHeight = Math.min(16, height);
    const hasText = height >= barHeight + 12;
    ctx.clearRect(0, 0, width, height);

    // Track.
    ctx.fillStyle = "#222a33";
    ctx.fillRect(0, 0, width, barHeight);

    // Level fill: green up to -6, amber to -1, red at the very top.
    const level = dbfsToFraction(dbfs);
    ctx.fillStyle = dbfs >= -1 ? "#e74c3c" : dbfs >= -6 ? "#f5b942" : "#2ecc71";
    ctx.fillRect(0, 0, width * level, barHeight);

    // Peak-hold line.
    const peakX = Math.min(width - 2, width * dbfsToFraction(peak));
    ctx.fillStyle = "#e8edf2";
    ctx.fillRect(peakX, 0, 2, barHeight);

    // Gridline ticks for every mark; labels only for the left ones so the
    // right side stays clear for the numeric readout.
    ctx.font = "11px -apple-system, system-ui, sans-serif";
    for (const db of GRID_DB) {
      const x = width * dbfsToFraction(db);
      ctx.fillStyle = "#3a4552";
      ctx.fillRect(Math.min(x, width - 1), 0, 1, barHeight);
      if (hasText && db <= -20) {
        ctx.fillStyle = "#8b98a5";
        ctx.textAlign = "center";
        ctx.fillText(`${db}`, Math.max(10, x), height - 1);
      }
    }

    // Numeric readout, right-aligned under the bar.
    if (hasText) {
      ctx.fillStyle = dbfs >= -6 ? "#f5b942" : "#e8edf2";
      ctx.textAlign = "right";
      const readout = dbfs <= DBFS_FLOOR ? "—" : `${dbfs.toFixed(1)} dBFS`;
      ctx.fillText(readout, width, height - 1);
      ctx.textAlign = "left";
    }
  }
}
