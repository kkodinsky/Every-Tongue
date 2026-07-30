import { describe, expect, it } from "vitest";
import { GATE_OFF_DB, GATE_PROCESSOR_NAME, gateWorkletSource } from "./noiseGate";

/// These tests evaluate the actual worklet source string — the same bytes the
/// browser's audio thread runs — with the worklet globals stubbed. There is no
/// separate "testable" copy of the kernel to drift out of sync.

const SAMPLE_RATE = 48000;
const BLOCK = 128;

interface ProcessorLike {
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: { floorDb: Float32Array },
  ): boolean;
}

function instantiate(): ProcessorLike {
  const registered = new Map<string, new () => ProcessorLike>();
  class FakeAudioWorkletProcessor {}
  const factory = new Function(
    "registerProcessor",
    "AudioWorkletProcessor",
    "sampleRate",
    gateWorkletSource(),
  );
  factory(
    (name: string, cls: new () => ProcessorLike) => registered.set(name, cls),
    FakeAudioWorkletProcessor,
    SAMPLE_RATE,
  );
  const Processor = registered.get(GATE_PROCESSOR_NAME);
  if (!Processor) throw new Error("worklet source registered nothing");
  return new Processor();
}

/// Drive `seconds` of a sine at `amplitude` through the gate and return every
/// output block, so tests can inspect any point on the timeline.
function run(
  proc: ProcessorLike,
  amplitude: number,
  seconds: number,
  floorDb: number,
  frequency = 440,
): { input: Float32Array[]; output: Float32Array[] } {
  const blocks = Math.round((seconds * SAMPLE_RATE) / BLOCK);
  const inputs: Float32Array[] = [];
  const outputs: Float32Array[] = [];
  const params = { floorDb: new Float32Array([floorDb]) };
  let n = 0;
  for (let b = 0; b < blocks; b++) {
    const input = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++, n++) {
      input[i] = amplitude * Math.sin((2 * Math.PI * frequency * n) / SAMPLE_RATE);
    }
    const output = new Float32Array(BLOCK);
    proc.process([[input]], [[output]], params);
    inputs.push(input);
    outputs.push(output);
  }
  return { input: inputs, output: outputs };
}

const maxAbs = (block: Float32Array) => block.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const dbAmp = (db: number) => Math.pow(10, db / 20);

describe("noise gate kernel", () => {
  it("passes everything through when the floor is off", () => {
    const { input, output } = run(instantiate(), dbAmp(-60), 0.2, GATE_OFF_DB);
    // Bit-for-bit: bypass means gain pinned at exactly 1.
    expect(output[output.length - 1]).toEqual(input[input.length - 1]);
    expect(output[0]).toEqual(input[0]);
  });

  it("passes speech-level signal above the floor", () => {
    const { input, output } = run(instantiate(), dbAmp(-20), 0.3, -45);
    const last = output.length - 1;
    // After the envelope settles the gate is fully open.
    expect(maxAbs(output[last]!)).toBeGreaterThan(maxAbs(input[last]!) * 0.99);
  });

  it("silences sustained signal below the floor once the hold expires", () => {
    // -60 dBFS is well under a -45 floor but nonzero, so leakage would show.
    const { output } = run(instantiate(), dbAmp(-60), 1.0, -45);
    // Hold 0.4 s + release 0.06 s: by 1 s the gate must be fully closed.
    expect(maxAbs(output[output.length - 1]!)).toBe(0);
  });

  it("stays open through the hold window after speech stops", () => {
    const proc = instantiate();
    run(proc, dbAmp(-20), 0.2, -45); // speech
    // A -70 dBFS tail: below the floor but observable if the gate is open.
    const tail = run(proc, dbAmp(-70), 0.25, -45);
    // 0.25 s into the tail is inside the 0.4 s hold — still passing audio.
    const at200ms = Math.floor((0.2 * SAMPLE_RATE) / BLOCK);
    expect(maxAbs(tail.output[at200ms]!)).toBeGreaterThan(maxAbs(tail.input[at200ms]!) * 0.99);
  });

  it("closes after the hold and reopens quickly when speech resumes", () => {
    const proc = instantiate();
    run(proc, dbAmp(-20), 0.2, -45); // speech
    const quiet = run(proc, dbAmp(-70), 1.0, -45); // long quiet tail
    expect(maxAbs(quiet.output[quiet.output.length - 1]!)).toBe(0); // closed
    const resumed = run(proc, dbAmp(-20), 0.1, -45); // speech again
    // Envelope (15 ms) + attack (5 ms): fully open well within 50 ms.
    const at50ms = Math.floor((0.05 * SAMPLE_RATE) / BLOCK);
    expect(maxAbs(resumed.output[at50ms]!)).toBeGreaterThan(
      maxAbs(resumed.input[at50ms]!) * 0.99,
    );
  });

  it("starts open so the first utterance of a session is never clipped", () => {
    const { input, output } = run(instantiate(), dbAmp(-20), 0.01, -45);
    // The very first block passes at full gain (hold starts armed).
    expect(maxAbs(output[0]!)).toBeGreaterThan(maxAbs(input[0]!) * 0.99);
  });

  it("holds the gate open on signal present on only one channel", () => {
    const proc = instantiate();
    const params = { floorDb: new Float32Array([-45]) };
    const loud = new Float32Array(BLOCK).fill(dbAmp(-20));
    const silent = new Float32Array(BLOCK);
    const outA = new Float32Array(BLOCK);
    const outB = new Float32Array(BLOCK);
    // Feed 0.5 s: channel 0 silent, channel 1 carrying signal — the envelope
    // must see channel 1, or an un-isolated 2-channel capture with the mic on
    // input 2 would be gated to silence.
    const blocks = Math.round((0.5 * SAMPLE_RATE) / BLOCK);
    for (let b = 0; b < blocks; b++) proc.process([[silent, loud]], [[outA, outB]], params);
    expect(maxAbs(outB)).toBeGreaterThan(dbAmp(-20) * 0.99);
  });
});
