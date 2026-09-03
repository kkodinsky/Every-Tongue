/// The states a translation feed moves through:
/// idle → connecting → live ⇄ holding;
/// live/holding/connecting → reconnecting → (live | failed); any → idle on stop.
///
/// Only the type lives here now. The engine drives its own transitions
/// (channel/geminiChannel.ts: start, goLive, handleDrop, stop), and the
/// state machine class that used to sit beside this type — a port of the
/// retired iOS client's, with a `fetchingSecret` state for a server-minted
/// credential that no longer exists — was driven by nothing but its own tests.
export type TranslationState =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "holding" }
  | { kind: "reconnecting"; attempt: number }
  | { kind: "failed"; message: string };
