import { describe, expect, it } from "vitest";
import { parseRealtimeEvent } from "./realtimeEvent";

// Mirrors Tests/RealtimeEventTests.swift.
describe("parseRealtimeEvent", () => {
  it("parses an output transcript delta", () => {
    expect(
      parseRealtimeEvent(
        '{"event_id":"ev_1","type":"session.output_transcript.delta","delta":"Hello ","elapsed_ms":120}',
      ),
    ).toEqual({ kind: "outputTranscriptDelta", delta: "Hello " });
  });

  it("parses an input transcript delta", () => {
    expect(
      parseRealtimeEvent('{"event_id":"ev_2","type":"session.input_transcript.delta","delta":"Tere "}'),
    ).toEqual({ kind: "inputTranscriptDelta", delta: "Tere " });
  });

  it("ignores a delta event without a delta field", () => {
    expect(parseRealtimeEvent('{"type":"session.output_transcript.delta"}')).toEqual({
      kind: "ignored",
      type: "session.output_transcript.delta",
    });
  });

  it("parses a server error", () => {
    expect(parseRealtimeEvent('{"type":"error","error":{"message":"session expired"}}')).toEqual({
      kind: "serverError",
      message: "session expired",
    });
  });

  it("falls back to a generic message when the error has none", () => {
    expect(parseRealtimeEvent('{"type":"error"}')).toEqual({
      kind: "serverError",
      message: "unknown server error",
    });
  });

  it("ignores unknown event types", () => {
    expect(parseRealtimeEvent('{"type":"session.updated"}')).toEqual({
      kind: "ignored",
      type: "session.updated",
    });
  });

  it("ignores garbage", () => {
    expect(parseRealtimeEvent("not json")).toEqual({ kind: "ignored", type: "unparseable" });
  });

  it("decodes ArrayBuffer payloads (binary data-channel messages)", () => {
    const buffer = new TextEncoder().encode(
      '{"type":"session.output_transcript.delta","delta":"Hi"}',
    ).buffer;
    expect(parseRealtimeEvent(buffer)).toEqual({ kind: "outputTranscriptDelta", delta: "Hi" });
  });
});
