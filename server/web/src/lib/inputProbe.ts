/// The input level, measured off the audio graph instead of off the screen.
///
/// The rail's clock (lib/activityTrace) asks once a second whether the
/// speaker was audible. Until 2026-11-13 the only thing that could answer was
/// a screen's VU meter, and a meter is drawn on requestAnimationFrame — which
/// the browser stops the moment the console is behind another window, and
/// which Settings does not run at all during a session. That is exactly the
/// booth where the laptop is also the slides machine, so the console went
/// blind to its own input for the whole sermon and recorded the blindness as
/// a quiet room.
///
/// An AnalyserNode keeps filling its buffer whether or not anything is
/// painted, and a one-second timer still fires in a background tab. So this
/// holds an analyser with the largest window it allows — about two thirds of a
/// second at 48 kHz — and is read from that timer.
import { rmsToDbfs } from "./audioMath";

/// 32768 samples: the largest an AnalyserNode accepts, so one read covers most
/// of the second since the last one.
const PROBE_FFT_SIZE = 32768;
/// The level is the loudest of these slices, not the mean of the window: a
/// short phrase in an otherwise quiet second must still count as speech, and
/// averaging it against the silence around it would lose it under the gate.
const PROBE_SLICES = 16;

export class InputProbe {
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  private buffer: Float32Array<ArrayBuffer> | null = null;

  /// Follow `stream`, or stop when it is null. Cheap to call every tick: it
  /// does nothing while the stream is unchanged.
  attach(stream: MediaStream | null): void {
    if (stream === this.stream) return;
    this.detach();
    this.stream = stream;
    if (!stream || typeof AudioContext === "undefined") return;
    try {
      this.context = new AudioContext();
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = PROBE_FFT_SIZE;
      this.analyser.smoothingTimeConstant = 0;
      this.source = this.context.createMediaStreamSource(stream);
      this.source.connect(this.analyser);
      this.buffer = new Float32Array(this.analyser.fftSize);
    } catch {
      // No measurement is an honest answer; a thrown tick is not.
      this.detach();
      this.stream = stream;
    }
  }

  /// The loudest slice of the last window in dBFS, or null when there is
  /// nothing measuring — which the caller must treat as unknown, not as quiet.
  read(): number | null {
    if (!this.analyser || !this.buffer || this.context?.state !== "running") return null;
    this.analyser.getFloatTimeDomainData(this.buffer);
    return loudestSliceDbfs(this.buffer, PROBE_SLICES);
  }

  detach(): void {
    this.source?.disconnect();
    void this.context?.close().catch(() => {});
    this.context = null;
    this.analyser = null;
    this.source = null;
    this.buffer = null;
    this.stream = null;
  }
}

/// RMS of each of `slices` equal parts of `samples`, loudest one, in dBFS.
export function loudestSliceDbfs(samples: ArrayLike<number>, slices: number): number {
  const size = Math.max(1, Math.floor(samples.length / Math.max(1, slices)));
  let loudest = 0;
  for (let start = 0; start + size <= samples.length; start += size) {
    let sumSquares = 0;
    for (let i = start; i < start + size; i += 1) sumSquares += samples[i]! * samples[i]!;
    loudest = Math.max(loudest, Math.sqrt(sumSquares / size));
  }
  return rmsToDbfs(loudest);
}
