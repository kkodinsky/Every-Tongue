/// Noise gate on the capture path: audio below an operator-set dBFS floor is
/// silenced before it ever reaches the translation engine, so the recognizer
/// stops chewing on room rumble, HVAC, and distant chatter between speakers.
///
/// Runs as an AudioWorklet, not a polled gain node: the worklet processes on
/// the audio thread sample-by-sample, so the gate keeps working (and keeps its
/// ~5 ms attack) even when the tab is backgrounded and main-thread timers are
/// throttled to a second — a stuck gate on the capture path is a mute service.
///
/// The processor source is a plain-JS string (no bundler transforms), and the
/// unit tests evaluate that same string — the code under test is byte-for-byte
/// the code the browser runs.
///
/// Deliberately NOT an adaptive "translation zone" threshold: a level gate can
/// only tell how loud, never who — the stage interpreter close to the mic is
/// louder than the distant speaker, so adapting the floor to recent RMS would
/// pass exactly the voice it was meant to block. Bleed is solved upstream by
/// feeding the console an isolated channel; this gate only keeps sub-floor
/// noise out of the recognizer.

export const GATE_PROCESSOR_NAME = "noise-gate";

/// Param value meaning "gate off". The kernel treats anything at or below
/// −100 dBFS as bypass — real signals never sit down there, and it keeps the
/// AudioParam a plain number instead of needing a second on/off channel.
export const GATE_OFF_DB = -200;

/// Slider range on the Live screen. −80 is the meter's own floor ("no
/// signal"), so the bottom of the range doubles as Off; −30 is as high as a
/// gate can sensibly sit — a floor above normal speech level mutes the service.
export const GATE_FLOOR_MIN_DB = -80;
export const GATE_FLOOR_MAX_DB = -30;

/// The processor: an RMS envelope follower driving a 0/1 gain with fast
/// attack, a hold, and a gentle release.
///
/// Tuning, chosen for speech into an ASR (not for musicality):
/// - 15 ms RMS window: fast enough to catch a word onset within a syllable's
///   first milliseconds, slow enough not to flutter on waveform zero-crossings.
/// - 5 ms attack: the gate opens essentially instantly once speech crosses the
///   floor. The first ~10 ms of an onset is attenuated while the envelope
///   catches up — inaudible, and harmless to recognition.
/// - 400 ms hold: gaps between words never close the gate, so it can't chatter
///   mid-sentence or clip word tails. Hold doubles as hysteresis: a level
///   hovering at the floor re-arms the hold on every crossing.
/// - 60 ms release: closing is a fade, not a click.
/// - The gate starts OPEN with a full hold, so the first utterance of a
///   session is never clipped while the envelope warms up from zero.
export function gateWorkletSource(): string {
  return `
class GateKernel {
  constructor(sampleRate) {
    this.envelope = 0; // running mean-square of the input
    this.gain = 1;
    this.envAlpha = 1 - Math.exp(-1 / (0.015 * sampleRate));
    this.attackStep = 1 / (0.005 * sampleRate);
    this.releaseStep = 1 / (0.06 * sampleRate);
    this.holdSamples = Math.round(0.4 * sampleRate);
    this.holdRemaining = this.holdSamples;
  }

  /// Gate one block. channels: input Float32Arrays (>=1); outChannels: output
  /// Float32Arrays to fill. floorDb <= -100 bypasses (gain pinned open).
  process(channels, outChannels, floorDb) {
    const bypass = floorDb <= -100;
    // dBFS is amplitude (20·log10), envelope is mean-square — so the
    // threshold in power terms is 10^(dB/10).
    const floorPower = Math.pow(10, floorDb / 10);
    const frames = channels[0].length;
    for (let i = 0; i < frames; i++) {
      // Envelope across all channels, so signal present on only one channel
      // of an un-isolated multi-channel capture still holds the gate open.
      let power = 0;
      for (let c = 0; c < channels.length; c++) {
        const v = channels[c][i];
        power += v * v;
      }
      this.envelope += this.envAlpha * (power / channels.length - this.envelope);

      let target;
      if (bypass || this.envelope >= floorPower) {
        target = 1;
        this.holdRemaining = this.holdSamples;
      } else if (this.holdRemaining > 0) {
        this.holdRemaining -= 1;
        target = 1;
      } else {
        target = 0;
      }
      if (this.gain < target) this.gain = Math.min(target, this.gain + this.attackStep);
      else if (this.gain > target) this.gain = Math.max(target, this.gain - this.releaseStep);

      for (let c = 0; c < outChannels.length; c++) {
        const src = channels[c] ?? channels[0];
        outChannels[c][i] = src[i] * this.gain;
      }
    }
  }
}

class NoiseGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.kernel = new GateKernel(sampleRate);
  }
  static get parameterDescriptors() {
    return [{ name: "floorDb", defaultValue: ${GATE_OFF_DB}, minValue: ${GATE_OFF_DB}, maxValue: 0, automationRate: "k-rate" }];
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0 || !output || output.length === 0) return true;
    this.kernel.process(input, output, parameters.floorDb[0]);
    return true;
  }
}

registerProcessor(${JSON.stringify(GATE_PROCESSOR_NAME)}, NoiseGateProcessor);
`;
}

export interface NoiseGate {
  /// The gated stream — hand this to the engine instead of the capture stream.
  stream: MediaStream;
  /// True once close() has run; a closed gate's setFloorDb is a no-op, which
  /// lets the store keep a set of handles without tracking engine rotations.
  readonly closed: boolean;
  /// Move the floor live (null = off). Takes effect within one audio block.
  setFloorDb(db: number | null): void;
  close(): void;
}

/// Build the gate graph on its own AudioContext: input → worklet → stream out.
/// Always built, even with the floor off, so the operator can engage the gate
/// mid-service — the engine already holds this stream and can't be handed a
/// different one later.
///
/// Throws when the worklet can't be created or the context won't run — the
/// caller MUST fall back to the ungated stream. A suspended context on the
/// capture path outputs silence, which here would mean a mute service; better
/// no gate than that.
export async function createNoiseGate(
  input: MediaStream,
  floorDb: number | null,
  onError?: (message: string) => void,
): Promise<NoiseGate> {
  const context = new AudioContext();
  try {
    const url = URL.createObjectURL(
      new Blob([gateWorkletSource()], { type: "application/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const source = context.createMediaStreamSource(input);
    const node = new AudioWorkletNode(context, GATE_PROCESSOR_NAME);
    const destination = context.createMediaStreamDestination();
    source.connect(node);
    node.connect(destination);
    const param = node.parameters.get("floorDb");
    if (!param) throw new Error("gate worklet has no floorDb param");
    param.value = floorDb ?? GATE_OFF_DB;

    await context.resume().catch(() => {});
    if ((context.state as string) !== "running") {
      throw new Error(`gate audio context ${context.state}`);
    }

    let closed = false;

    // The context suspending MID-SERVICE would mute the capture path — the
    // silent-service failure mode. Recover on state change and on the next
    // gesture (same pattern as OutputRouter), and report it either way so the
    // event log explains any gap.
    const resumeOnGesture = () => void context.resume().catch(() => {});
    for (const evt of ["pointerdown", "keydown"]) {
      document.addEventListener(evt, resumeOnGesture);
    }
    context.onstatechange = () => {
      if (closed) return;
      if ((context.state as string) !== "running") {
        onError?.(
          `input gate audio context ${context.state} — capture is muted until it resumes (click the page)`,
        );
        void context.resume().catch(() => {});
      }
    };

    return {
      stream: destination.stream,
      get closed() {
        return closed;
      },
      setFloorDb(db: number | null): void {
        if (!closed) param.value = db ?? GATE_OFF_DB;
      },
      close(): void {
        closed = true;
        for (const evt of ["pointerdown", "keydown"]) {
          document.removeEventListener(evt, resumeOnGesture);
        }
        try {
          source.disconnect();
          node.disconnect();
        } catch {
          /* already torn down */
        }
        void context.close().catch(() => {});
      },
    };
  } catch (e) {
    void context.close().catch(() => {});
    throw e;
  }
}
