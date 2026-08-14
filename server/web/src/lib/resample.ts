/// Sample-rate conversion for the router's raw-PCM path (the Gemini engine
/// speaks 24 kHz; the output device's context runs at its own rate, usually 48).
///
/// This exists because handing an AudioBuffer to the graph at a rate the context
/// does not run at is NOT free, and what it costs is audible. Blink resamples
/// such a buffer inside AudioBufferSourceNode by LINEAR INTERPOLATION, which for
/// a 24→48 kHz speech feed leaves the upsampling images only ~8 dB down at
/// 12 kHz and ~20 dB at 18 kHz — heard as a hard, tizzy edge on every sibilant.
/// Two further artefacts ride along, both from resampling each chunk in
/// isolation: the interpolator has no memory across chunk boundaries, and a
/// chunk whose length is not a whole number of output frames leaves the next
/// one starting mid-frame. At Gemini's ~4 chunks a second that is a periodic
/// tick under the voice. Together they are what the church's engineer heard off
/// the board as "8-bit" on the Gemini engine — and only on Gemini, because the
/// Azure path arrives as WAV and decodeAudioData resamples it properly.
///
/// So: convert to the context's own rate here, with a real filter and with
/// state that survives across chunks, and hand the graph a buffer it can play
/// untouched.
///
/// Windowed-sinc, and POLYPHASE-EXACT rather than approximated. Both rates are
/// integers, so the ratio is rational: reduced by their gcd, the fractional part
/// of the read position visits exactly `outputRate / gcd` distinct sub-phases
/// (147 for 24k→44.1k, 2 for 24k→48k). Every kernel that will ever be needed is
/// precomputed once, position is tracked in integer arithmetic, and the phase
/// therefore cannot drift over a 90-minute service.

/// Filter length. 32 taps of Blackman-windowed sinc puts the images well below
/// audibility — the point of the exercise — while costing ~1 ms of main thread
/// per 250 ms chunk, which is nothing next to the decode the Azure path already
/// does on the same queue.
const TAPS = 32;
const HALF = TAPS / 2;

/// Above this the polyphase table is not worth its memory (TAPS floats per
/// phase), so those rates fall back to computing each phase's kernel on demand.
/// No device rate paired with 16/24/48 kHz comes anywhere near it; this is a
/// guard against an exotic rate, not a case that runs.
const MAX_PHASES = 4096;

const sinc = (x: number): number => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));

/// Blackman over [-HALF, HALF], reaching exactly zero at both ends so the
/// truncated kernel has no step discontinuity to ring on.
const blackman = (x: number): number =>
  0.42 + 0.5 * Math.cos((Math.PI * x) / HALF) + 0.08 * Math.cos((2 * Math.PI * x) / HALF);

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

export class Resampler {
  readonly inputRate: number;
  readonly outputRate: number;

  /// Sub-phases the read position visits, and how many input samples it
  /// advances per that many output samples. `phase / phases` is the fractional
  /// part of the next output sample's position in the input.
  private readonly phases: number;
  private readonly step: number;
  /// kernel[phase] when tabulated up front; null past MAX_PHASES.
  private readonly table: Float32Array[] | null;
  /// Nyquist of the narrower side, in cycles per INPUT sample. Upsampling is
  /// limited by the input (0.5); downsampling must come down to the output's
  /// Nyquist or the fold-back is worse than the imaging this replaces.
  private readonly cutoff: number;

  /// Input that has not yet been read past, preceded by the HALF-1 samples of
  /// history the kernel reaches back for. Starts as zeros so the very first
  /// output sample is centred on the very first input sample.
  private tail: Float32Array;
  /// Integer part of the next output sample's position within `tail`.
  private index = HALF - 1;
  private phase = 0;

  constructor(inputRate: number, outputRate: number) {
    if (!(inputRate > 0) || !(outputRate > 0)) {
      throw new Error(`resampler needs positive rates, got ${inputRate}→${outputRate}`);
    }
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    const divisor = gcd(inputRate, outputRate);
    this.phases = outputRate / divisor;
    this.step = inputRate / divisor;
    this.cutoff = 0.5 * Math.min(1, outputRate / inputRate);
    this.tail = new Float32Array(HALF - 1);
    this.table =
      this.phases <= MAX_PHASES
        ? Array.from({ length: this.phases }, (_, phase) => this.kernelFor(phase))
        : null;
  }

  /// True when input and output rates match, so callers can skip the copy
  /// entirely rather than run an identity filter over every chunk.
  get isIdentity(): boolean {
    return this.inputRate === this.outputRate;
  }

  /// One phase's kernel: tap t reads input sample (index - HALF + 1 + t), whose
  /// distance from the read position is t - HALF + 1 - phase/phases.
  ///
  /// Normalized to unit DC gain, so conversion cannot change the feed's level —
  /// a resampler that quietly shifted the house output by a fraction of a dB
  /// would be its own bug report.
  private kernelFor(phase: number): Float32Array {
    const kernel = new Float32Array(TAPS);
    const frac = phase / this.phases;
    let sum = 0;
    for (let t = 0; t < TAPS; t++) {
      const x = t - HALF + 1 - frac;
      // Outside the window the kernel is zero by definition; inside, sinc is
      // scaled to the cutoff so downsampling actually band-limits.
      const value =
        Math.abs(x) >= HALF ? 0 : 2 * this.cutoff * sinc(2 * this.cutoff * x) * blackman(x);
      kernel[t] = value;
      sum += value;
    }
    if (sum !== 0) {
      for (let t = 0; t < TAPS; t++) kernel[t] = kernel[t]! / sum;
    }
    return kernel;
  }

  private kernel(phase: number): Float32Array {
    return this.table ? this.table[phase]! : this.kernelFor(phase);
  }

  /// Convert one chunk. The returned length varies by a sample or two around
  /// the ideal ratio — the filter needs HALF samples of lookahead, so a chunk's
  /// last few output samples come out with the NEXT chunk. Over a service the
  /// counts stay in lockstep with the input; nothing accumulates.
  ///
  /// Callers must tolerate an empty result: the first chunk of a session is
  /// partly consumed filling the filter.
  process(samples: Float32Array): Float32Array {
    if (this.isIdentity) return samples;
    if (samples.length === 0) return new Float32Array(0);

    const buffer = new Float32Array(this.tail.length + samples.length);
    buffer.set(this.tail, 0);
    buffer.set(samples, this.tail.length);

    // The kernel spans (index - HALF + 1) … (index + HALF), so the read position
    // may only walk to where that last tap still lands inside the buffer.
    const limit = buffer.length - HALF - 1;
    let index = this.index;
    let phase = this.phase;

    // Counted first so the result is one exact allocation rather than a growing
    // array — this runs on the main thread of a live console.
    let count = 0;
    for (let i = index, p = phase; i <= limit; count++) {
      const advanced = p + this.step;
      i += Math.floor(advanced / this.phases);
      p = advanced % this.phases;
    }

    const out = new Float32Array(count);
    for (let n = 0; n < count; n++) {
      const kernel = this.kernel(phase);
      const start = index - HALF + 1;
      let acc = 0;
      for (let t = 0; t < TAPS; t++) acc += buffer[start + t]! * kernel[t]!;
      out[n] = acc;
      const advanced = phase + this.step;
      index += Math.floor(advanced / this.phases);
      phase = advanced % this.phases;
    }

    // Keep exactly the history the next call's first kernel reaches back for,
    // and re-express the read position relative to it.
    this.tail = buffer.slice(index - (HALF - 1));
    this.index = HALF - 1;
    this.phase = phase;
    return out;
  }
}
