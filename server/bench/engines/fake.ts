/// A stand-in engine that needs no key, no network and no real time. It exists
/// so the whole pipeline (run, resume, score, compare, report) can be exercised
/// in the test suite and tried from the command line with `--engine fake`.
///
/// It "translates" by looking the recording up and returning the reference with
/// a chosen share of its words dropped. So a fake at 0.9 must outscore a fake at
/// 0.5, and if the report ever says otherwise the bug is in the benchmark.

import { createHash } from "node:crypto";
import { INPUT_RATE } from "../audio";
import { rng } from "../stats";
import type { TranslateResult } from "../types";
import type { Engine, TranslateRequest } from "./engine";

export interface FakeCase {
  samples: Float32Array;
  transcript: string;
  references: Record<string, string>;
}

function fingerprint(samples: Float32Array): string {
  const head = samples.subarray(0, Math.min(samples.length, 8000));
  return createHash("sha1")
    .update(Buffer.from(head.buffer, head.byteOffset, head.byteLength))
    .update(String(samples.length))
    .digest("hex");
}

export class FakeEngine implements Engine {
  readonly variant: string;
  readonly system = "fake";
  private readonly known = new Map<string, FakeCase>();
  private calls = 0;

  constructor(
    cases: readonly FakeCase[],
    /// Share of the reference's words that survive, 0 to 1.
    private readonly keep: number,
    /// Fail this many sessions before succeeding, to exercise retries.
    private failFirst = 0,
  ) {
    this.variant = `fake-${Math.round(keep * 100)}`;
    for (const entry of cases) this.known.set(fingerprint(entry.samples), entry);
  }

  supports(_sourceLang: string, _target: string): boolean {
    return true;
  }

  describe(): Record<string, unknown> {
    return { engine: "fake", keep: this.keep };
  }

  estimateUsd(): number {
    return 0;
  }

  sessionSeconds(): number {
    return 0;
  }

  async translate(request: TranslateRequest): Promise<TranslateResult> {
    if (this.failFirst > 0) {
      this.failFirst -= 1;
      throw new Error("fake engine: simulated session failure");
    }
    const entry = this.known.get(fingerprint(request.samples));
    if (!entry) throw new Error("fake engine: unknown recording");
    const clipSeconds = request.samples.length / INPUT_RATE;
    const reference = entry.references[request.target] ?? entry.transcript;
    // Different on every call, so trials differ as a real model's do, and the
    // same for the same sequence of calls, so a test can pin a number.
    const random = rng(this.calls++ * 7919 + Math.round(this.keep * 1000));
    const words = reference.split(/\s+/).filter((_, i) => i === 0 || random() < this.keep);
    const outputText = words.join(" ");
    const audioSeconds = clipSeconds * 0.9;
    return {
      inputText: entry.transcript,
      outputText,
      outputPcm: Buffer.alloc(0),
      outputRate: 24000,
      timing: {
        setupMs: 1,
        realtimeFactor: 1,
        clipSeconds,
        audio: [{ t: 2, dur: audioSeconds }],
        text: [{ t: clipSeconds + 1, chars: Math.max(1, outputText.length) }],
        reconnects: 0,
        closes: [],
      },
    };
  }
}
