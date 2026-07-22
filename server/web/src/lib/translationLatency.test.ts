import { describe, expect, it } from "vitest";
import { TranslationLatency } from "./translationLatency";

// Mirrors Tests/TranslationLatencyTests.swift. Timestamps are epoch ms.
describe("TranslationLatency", () => {
  it("records the elapsed time from the latest input delta to an output delta", () => {
    const latency = new TranslationLatency();
    latency.recordInputTranscript(1_000_000);
    latency.recordOutputTranscript(1_000_420);
    expect(latency.captionGapS).toBeCloseTo(0.42, 4);
  });

  it("uses the most recent input delta for the next output delta", () => {
    const latency = new TranslationLatency();
    latency.recordInputTranscript(1_000_000);
    latency.recordInputTranscript(1_000_300);
    latency.recordOutputTranscript(1_000_500);
    expect(latency.captionGapS).toBeCloseTo(0.2, 4);
  });

  it("leaves the gap unavailable when output arrives without input", () => {
    const latency = new TranslationLatency();
    latency.recordOutputTranscript(1_000_000);
    expect(latency.captionGapS).toBeNull();
  });

  it("clamps a negative gap to zero", () => {
    const latency = new TranslationLatency();
    latency.recordInputTranscript(1_000_500);
    latency.recordOutputTranscript(1_000_000);
    expect(latency.captionGapS).toBe(0);
  });

  it("reset clears the previous measurement", () => {
    const latency = new TranslationLatency();
    latency.recordInputTranscript(1_000_000);
    latency.recordOutputTranscript(1_000_420);
    latency.reset();
    expect(latency.captionGapS).toBeNull();
  });
});
