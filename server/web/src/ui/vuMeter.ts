/// Input level meter: RMS of the capture stream drawn into a specific canvas.
/// The canvas is passed in (not looked up by id) so it works no matter which
/// screen owns the meter.
export class VuMeter {
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private rafHandle = 0;

  attach(stream: MediaStream, canvas: HTMLCanvasElement): void {
    this.detachSource();
    this.canvas = canvas;
    this.context ??= new AudioContext();
    void this.context.resume().catch(() => {});
    this.analyser ??= this.context.createAnalyser();
    this.analyser.fftSize = 1024;
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.analyser);
    if (this.rafHandle === 0) this.loop();
  }

  detach(): void {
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
    if (!canvas || !this.analyser) return;

    const samples = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(samples);
    let sumSquares = 0;
    for (const sample of samples) {
      const centered = (sample - 128) / 128;
      sumSquares += centered * centered;
    }
    const rms = Math.sqrt(sumSquares / samples.length);
    const level = Math.min(1, rms * 3);

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = level > 0.9 ? "#e74c3c" : "#2ecc71";
    ctx.fillRect(0, 0, width * level, height);
  };
}
