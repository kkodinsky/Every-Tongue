import { describe, expect, it } from "vitest";
import { shouldRotate, type RotationPolicy } from "./rotationPolicy";

// Mirrors Tests/RotationPolicyTests.swift.
const policy: RotationPolicy = { softLimitS: 3000, hardLimitS: 3480, quietGapS: 1.5 };

describe("rotationPolicy", () => {
  it("does not rotate before the soft limit even when idle", () => {
    expect(shouldRotate(policy, 2999, 999)).toBe(false);
  });

  it("rotates after the soft limit during a quiet gap", () => {
    expect(shouldRotate(policy, 3000, 1.5)).toBe(true);
    expect(shouldRotate(policy, 3200, 5)).toBe(true);
  });

  it("waits past the soft limit while still speaking", () => {
    expect(shouldRotate(policy, 3200, 0.5)).toBe(false);
  });

  it("rotates at the hard limit regardless of activity", () => {
    expect(shouldRotate(policy, 3480, 0)).toBe(true);
    expect(shouldRotate(policy, 3600, 0)).toBe(true);
  });

  it("treats the quiet-gap boundary as inclusive", () => {
    expect(shouldRotate(policy, 3100, 1.49)).toBe(false);
    expect(shouldRotate(policy, 3100, 1.5)).toBe(true);
  });
});
