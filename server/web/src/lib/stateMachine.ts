/// Spec state machine:
/// idle → fetchingSecret → connecting → live ⇄ holding;
/// live/holding/connecting → reconnecting → (live | failed); any → idle on stop.
/// Port of Sources/Translation/TranslationState.swift.
export type TranslationState =
  | { kind: "idle" }
  | { kind: "fetchingSecret" }
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "holding" }
  | { kind: "reconnecting"; attempt: number }
  | { kind: "failed"; message: string };

export type TranslationEvent =
  | { kind: "startRequested" }
  | { kind: "secretReceived" }
  | { kind: "connected" }
  | { kind: "holdToggled" }
  | { kind: "connectionLost" }
  | { kind: "retryScheduled"; attempt: number }
  | { kind: "gaveUp"; message: string }
  | { kind: "stopRequested" };

/// The new state, or null when the event is invalid for the current state.
export function transition(state: TranslationState, event: TranslationEvent): TranslationState | null {
  if (event.kind === "stopRequested") return { kind: "idle" };

  switch (state.kind) {
    case "idle":
    case "failed":
      if (event.kind === "startRequested") return { kind: "fetchingSecret" };
      return null;
    case "fetchingSecret":
      if (event.kind === "secretReceived") return { kind: "connecting" };
      if (event.kind === "connectionLost") return { kind: "reconnecting", attempt: 1 };
      if (event.kind === "gaveUp") return { kind: "failed", message: event.message };
      return null;
    case "connecting":
      if (event.kind === "connected") return { kind: "live" };
      if (event.kind === "connectionLost") return { kind: "reconnecting", attempt: 1 };
      if (event.kind === "gaveUp") return { kind: "failed", message: event.message };
      return null;
    case "live":
      if (event.kind === "holdToggled") return { kind: "holding" };
      if (event.kind === "connectionLost") return { kind: "reconnecting", attempt: 1 };
      return null;
    case "holding":
      if (event.kind === "holdToggled") return { kind: "live" };
      if (event.kind === "connectionLost") return { kind: "reconnecting", attempt: 1 };
      return null;
    case "reconnecting":
      if (event.kind === "connected") return { kind: "live" };
      if (event.kind === "retryScheduled" && event.attempt === state.attempt + 1) {
        return { kind: "reconnecting", attempt: event.attempt };
      }
      if (event.kind === "gaveUp") return { kind: "failed", message: event.message };
      return null;
  }
}

export class TranslationStateMachine {
  state: TranslationState = { kind: "idle" };

  /// Applies an event. Returns the new state, or null when the event is
  /// invalid for the current state (state is left unchanged).
  apply(event: TranslationEvent): TranslationState | null {
    const next = transition(this.state, event);
    if (next === null) return null;
    this.state = next;
    return next;
  }
}

export const MAX_ATTEMPTS = 5;

/// Delay in seconds before the given 1-based attempt: 1, 2, 4, 8, 16.
/// null when attempts are exhausted.
export function backoffDelayS(attempt: number): number | null {
  if (attempt < 1 || attempt > MAX_ATTEMPTS) return null;
  return Math.min(2 ** (attempt - 1), 16);
}
