/// One parsed message from the OpenAI realtime *translation* data channel.
/// Translation sessions (docs verified 2026-07-17) emit
/// `session.output_transcript.delta` / `session.input_transcript.delta`
/// with a bare `delta` string — no item_id, no done event.
/// Port of Sources/Translation/RealtimeEvent.swift.
export type RealtimeEvent =
  | { kind: "outputTranscriptDelta"; delta: string }
  | { kind: "inputTranscriptDelta"; delta: string }
  | { kind: "serverError"; message: string }
  | { kind: "ignored"; type: string };

export function parseRealtimeEvent(raw: string | ArrayBuffer): RealtimeEvent {
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "ignored", type: "unparseable" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "ignored", type: "unparseable" };
  }

  const object = parsed as Record<string, unknown>;
  const type = object.type;
  if (typeof type !== "string") return { kind: "ignored", type: "unparseable" };

  switch (type) {
    case "session.output_transcript.delta":
    case "session.input_transcript.delta": {
      const delta = object.delta;
      if (typeof delta !== "string") return { kind: "ignored", type };
      return type === "session.output_transcript.delta"
        ? { kind: "outputTranscriptDelta", delta }
        : { kind: "inputTranscriptDelta", delta };
    }
    case "error": {
      const error = object.error;
      const message =
        typeof error === "object" && error !== null && typeof (error as Record<string, unknown>).message === "string"
          ? ((error as Record<string, unknown>).message as string)
          : "unknown server error";
      return { kind: "serverError", message };
    }
    default:
      return { kind: "ignored", type };
  }
}
