import { describe, expect, it } from "vitest";
import { MAX_RECOMMENDED_SESSIONS, recommendedSessions } from "./machine";

describe("recommendedSessions", () => {
  it("is half the cores on a machine with memory to spare", () => {
    expect(recommendedSessions({ cores: 4, memoryGb: 8 })).toBe(2);
    expect(recommendedSessions({ cores: 8, memoryGb: 8 })).toBe(4);
    expect(recommendedSessions({ cores: 10, memoryGb: null })).toBe(5);
  });

  it("is lowered by a small memory, never raised by one", () => {
    expect(recommendedSessions({ cores: 16, memoryGb: 2 })).toBe(3);
    expect(recommendedSessions({ cores: 4, memoryGb: 8 })).toBe(2);
  });

  it("assumes four cores when the browser does not say", () => {
    expect(recommendedSessions({ cores: null, memoryGb: null })).toBe(2);
  });

  it("stays between one and the ceiling", () => {
    expect(recommendedSessions({ cores: 1, memoryGb: 0.25 })).toBe(1);
    expect(recommendedSessions({ cores: 64, memoryGb: 8 })).toBe(MAX_RECOMMENDED_SESSIONS);
  });
});
